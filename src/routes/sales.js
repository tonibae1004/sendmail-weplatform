// 세일즈 현황: 대시보드 집계, 주차·업종 일정, DB 현황, 업종별 본문 양식
const express = require('express');
const { db, getSetting, setSetting, blockedSets, isBlocked, normalizeEmail } = require('../db');
const { INDUSTRIES, PLATFORMS } = require('../categories');
const { TEMPLATES, templateKeyForIndustry } = require('../mail-templates');

const router = express.Router();

// ---------------------------------------------------------------------------
// 스키마 보강 (기존 DB에도 안전하게 적용)
// ---------------------------------------------------------------------------
function addColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('companies', 'contact_name', "TEXT DEFAULT ''");
addColumn('sends', 'contact_name', "TEXT DEFAULT ''");
addColumn('sends', 'newsletter_consent', 'INTEGER DEFAULT 0');
addColumn('sends', 'audit_status', "TEXT DEFAULT '미작성'");   // 무료진단: 미작성 | 작성중 | 전달완료
addColumn('sends', 'next_action', "TEXT DEFAULT ''");
addColumn('sends', 'assignee', "TEXT DEFAULT ''");
addColumn('sends', 'stage', "TEXT DEFAULT ''");                 // '' | 제안컨택 | 계약
addColumn('sends', 'message_id', "TEXT DEFAULT ''");           // 발송한 메일의 Message-ID (회신의 In-Reply-To와 맞춰 보는 용도)
db.exec('CREATE INDEX IF NOT EXISTS idx_sends_message_id ON sends(message_id)');
db.exec(`
CREATE TABLE IF NOT EXISTS week_plan (
  week_start TEXT PRIMARY KEY,      -- 그 주 월요일 (YYYY-MM-DD)
  industry TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS mail_templates (
  key TEXT PRIMARY KEY,
  subject TEXT DEFAULT '',
  body TEXT DEFAULT '',
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
`);

// ---------------------------------------------------------------------------
// 날짜·주차 계산  (주차 = 그 주 금요일이 속한 달의 N번째 주)
// ---------------------------------------------------------------------------
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));
const parseLocal = (s) => { const d = new Date(String(s || '').replace(' ', 'T')); return isNaN(d) ? null : d; };
const parseYmd = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); };
function weekInfo(monday) {
  const fri = addDays(monday, 4);
  const md = (d) => `${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
  return {
    start: ymd(monday),
    label: `${fri.getMonth() + 1}월 ${Math.ceil(fri.getDate() / 7)}주`,
    year: fri.getFullYear(),
    range: `${md(monday)} – ${md(fri)}`,
  };
}
const REPLIED = ['회신', '관심', '미팅'];
const isReplied = (r) => REPLIED.includes(r.reply_status);
const rate = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

function loadSends() {
  const rows = db.prepare(`
    SELECT s.id, s.campaign_id, s.company_name, s.contact_name, s.email, s.industry, s.status, s.reply_status, s.replied_at,
           s.sent_at, s.created_at, s.newsletter_consent, s.audit_status, s.next_action, s.assignee, s.stage
    FROM sends s JOIN campaigns c ON c.id = s.campaign_id
    WHERE c.kind = 'reference'`).all();
  for (const r of rows) {
    r.date = parseLocal(r.sent_at || r.created_at) || new Date();
    r.weekStart = ymd(mondayOf(r.date));
    r.industry = r.industry || '미분류';
  }
  return rows;
}

// 업종별 "아직 컨택하지 않은 이메일 보유 업체" 수
function remainingByIndustry(sends) {
  const contacted = new Set(sends.filter((s) => s.status === 'sent').map((s) => s.email));
  const out = {};
  for (const c of db.prepare("SELECT industry, email FROM companies WHERE email <> ''").all()) {
    const ind = c.industry || '미분류';
    if (!out[ind]) out[ind] = { withEmail: 0, remaining: 0 };
    out[ind].withEmail++;
    if (!contacted.has(c.email)) out[ind].remaining++;
  }
  return out;
}

function tally(list) {
  const sent = list.filter((s) => s.status === 'sent');
  const replied = sent.filter(isReplied);
  return {
    list: list.length,
    sent: sent.length,
    replied: replied.length,
    rate: rate(replied.length, sent.length),
    consent: list.filter((s) => s.newsletter_consent).length,
    rejected: sent.filter((s) => s.reply_status === '거절').length,
    noReply: sent.filter((s) => s.reply_status === '미응답').length,
  };
}

// ---------------------------------------------------------------------------
// 대시보드
// ---------------------------------------------------------------------------
router.get('/sales/dashboard', (req, res) => {
  const now = new Date();
  const thisMon = mondayOf(now);
  const thisWeek = weekInfo(thisMon);
  const period = ['week', 'month', 'lastMonth', 'quarter', 'all'].includes(req.query.period) ? req.query.period : 'week';
  const sends = loadSends();
  let from, to;
  if (period === 'month') { from = new Date(now.getFullYear(), now.getMonth(), 1); to = new Date(now.getFullYear(), now.getMonth() + 1, 1); }
  else if (period === 'lastMonth') { from = new Date(now.getFullYear(), now.getMonth() - 1, 1); to = new Date(now.getFullYear(), now.getMonth(), 1); }
  else if (period === 'quarter') { const q = Math.floor(now.getMonth() / 3); from = new Date(now.getFullYear(), q * 3, 1); to = new Date(now.getFullYear(), q * 3 + 3, 1); }
  else if (period === 'all') {
    // 전체 기간: 가장 먼저 등록된 업체·발송부터 오늘까지
    const firstCompany = db.prepare("SELECT MIN(created_at) AS t FROM companies WHERE created_at <> ''").get().t;
    const starts = sends.map((s) => s.date.getTime());
    if (firstCompany) starts.push(parseYmd(String(firstCompany).slice(0, 10)).getTime());
    from = starts.length ? addDays(new Date(Math.min(...starts)), 0) : addDays(now, 0);
    to = addDays(now, 1);
  }
  else { from = thisMon; to = addDays(thisMon, 7); }
  const remain = remainingByIndustry(sends);
  const plan = {};
  for (const p of db.prepare('SELECT week_start, industry FROM week_plan').all()) plan[p.week_start] = p.industry;

  // ---- 기간 지표 (01~07) ----
  const cohort = sends.filter((s) => s.date >= from && s.date < to);
  const t = tally(cohort);
  const newContacts = db.prepare('SELECT COUNT(*) AS n FROM companies WHERE created_at >= ? AND created_at < ?').get(`${ymd(from)} 00:00:00`, `${ymd(to)} 00:00:00`).n;
  const sentCohort = cohort.filter((s) => s.status === 'sent');
  const periodIndustries = Array.from(new Set(sentCohort.map((s) => s.industry)));
  const auditPending = sentCohort.filter((s) => isReplied(s) && s.audit_status !== '전달완료').length;
  const consentTotal = sends.filter((s) => s.newsletter_consent).length;

  // ---- 이번 주 / 다음 주 ----
  const weekSends = sends.filter((s) => s.weekStart === thisWeek.start);
  const weekIndustries = Array.from(new Set([plan[thisWeek.start], ...weekSends.filter((s) => s.status === 'sent').map((s) => s.industry)].filter(Boolean)));
  const wt = tally(weekSends);
  const weekRemaining = weekIndustries.reduce((n, ind) => n + ((remain[ind] || {}).remaining || 0), 0);
  const nextMon = addDays(thisMon, 7);
  const nextInfo = weekInfo(nextMon);
  const nextIndustry = plan[nextInfo.start] || '';

  // ---- 주간 업종별 현황 ----
  const sendWeeks = sends.map((s) => s.weekStart).sort();
  let startMon = addDays(thisMon, -21);
  if (sendWeeks.length) {
    const earliest = parseYmd(sendWeeks[0]);
    const floor = addDays(thisMon, -7 * 12);
    const cand = earliest < floor ? floor : earliest;
    if (cand < startMon) startMon = cand;
  }
  let endMon = addDays(thisMon, 21);
  for (const ws of Object.keys(plan)) { const d = parseYmd(ws); if (d > endMon && d <= addDays(thisMon, 7 * 10)) endMon = d; }
  const weeklyRows = [];
  for (let m = startMon; m <= endMon; m = addDays(m, 7)) {
    const info = weekInfo(m);
    const inWeek = sends.filter((s) => s.weekStart === info.start);
    const inds = Array.from(new Set([plan[info.start], ...inWeek.map((s) => s.industry)].filter(Boolean)));
    const status = info.start === thisWeek.start ? '진행중' : (m < thisMon ? '완료' : '예정');
    if (!inds.length) { weeklyRows.push({ ...info, industry: '', status, planned: false, empty: true }); continue; }
    for (const ind of inds) {
      const rows = inWeek.filter((s) => s.industry === ind);
      const x = tally(rows);
      const avail = (remain[ind] || {}).remaining || 0;
      // 리스트: 지난 주는 실제 대상 수, 이번 주는 대상 + 남은 리스트, 예정 주는 준비된 리스트
      const list = status === '완료' ? x.list : (status === '진행중' ? x.list + avail : avail);
      weeklyRows.push({ ...info, industry: ind, status, planned: plan[info.start] === ind, ...x, list });
    }
  }
  const done = weeklyRows.filter((r) => !r.empty && r.status !== '예정');
  const sum = (k) => done.reduce((n, r) => n + (r[k] || 0), 0);
  const totals = { list: sum('list'), sent: sum('sent'), replied: sum('replied'), rate: rate(sum('replied'), sum('sent')), consent: sum('consent'), rejected: sum('rejected'), noReply: sum('noReply') };

  // ---- 회신 광고주 ----
  const replies = sends.filter((s) => s.status === 'sent' && isReplied(s))
    .sort((a, b) => String(b.replied_at || '').localeCompare(String(a.replied_at || '')))
    .slice(0, 100)
    .map((s) => ({
      id: s.id, campaign_id: s.campaign_id, name: s.company_name || s.email, email: s.email, industry: s.industry,
      week: weekInfo(parseYmd(s.weekStart)).label, replied_at: (s.replied_at || '').slice(0, 10), reply_status: s.reply_status,
      audit_status: s.audit_status || '미작성', next_action: s.next_action || '', assignee: s.assignee || '', stage: s.stage || '',
      newsletter_consent: s.newsletter_consent ? 1 : 0,
    }));

  // ---- 전환 단계 ----
  const allSent = sends.filter((s) => s.status === 'sent');
  const allReplied = allSent.filter(isReplied);
  const funnel = [
    { label: '진단컨택 발송', value: allSent.length },
    { label: '회신', value: allReplied.length },
    { label: '무료진단 전달', value: allReplied.filter((s) => s.audit_status === '전달완료').length },
    { label: '제안컨택 전환', value: allSent.filter((s) => s.stage === '제안컨택' || s.stage === '계약').length },
    { label: '계약', value: allSent.filter((s) => s.stage === '계약').length },
  ];

  // ---- 오늘 할 일 ----
  const weekAgo = addDays(now, -7);
  const todo = {
    auditPending: allReplied.filter((s) => s.audit_status !== '전달완료').length,
    proposal: allSent.filter((s) => s.stage === '제안컨택').length,
    nextWeekList: nextIndustry ? ((remain[nextIndustry] || {}).remaining || 0) : 0,
    nextWeekIndustry: nextIndustry,
    remind: allSent.filter((s) => s.reply_status === '미응답' && s.date < weekAgo).length,
    newInquiries: db.prepare("SELECT COUNT(*) AS n FROM inquiries WHERE status = '신규'").get().n,
  };

  res.json({
    header: { team: '마케팅사업본부', label: `${thisWeek.year}년 ${thisWeek.label}차` },
    period, range: { from: ymd(from), to: ymd(addDays(to, -1)) },
    kpis: {
      newContacts,
      industries: periodIndustries.length, industryNames: periodIndustries, thisWeekIndustry: weekIndustries.join(' · '),
      sent: t.sent, replied: t.replied, rate: t.rate, auditPending,
      rejected: t.rejected, noReply: t.noReply, consent: t.consent, consentTotal,
    },
    thisWeek: { ...thisWeek, industries: weekIndustries, sent: wt.sent, target: wt.list + weekRemaining, replied: wt.replied, rate: wt.rate, consent: wt.consent, rejected: wt.rejected, noReply: wt.noReply },
    nextWeek: { ...nextInfo, industry: nextIndustry, listReady: nextIndustry ? ((remain[nextIndustry] || {}).remaining || 0) : 0 },
    weekly: { rows: weeklyRows, totals },
    replies, funnel, todo,
  });
});

// 발송 건별 영업 메모 (무료진단 · 다음 액션 · 담당 · 단계 · 뉴스레터 수신동의)
router.put('/sales/sends/:id', (req, res) => {
  const b = req.body || {};
  const cur = db.prepare('SELECT * FROM sends WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: '발송 건을 찾을 수 없습니다.' });
  const audit = b.audit_status !== undefined ? b.audit_status : (cur.audit_status || '미작성');
  const stage = b.stage !== undefined ? b.stage : (cur.stage || '');
  if (!['미작성', '작성중', '전달완료'].includes(audit)) return res.status(400).json({ error: '무료진단 상태값 오류' });
  if (!['', '제안컨택', '계약'].includes(stage)) return res.status(400).json({ error: '단계값 오류' });
  db.prepare('UPDATE sends SET audit_status = ?, next_action = ?, assignee = ?, stage = ?, newsletter_consent = ? WHERE id = ?').run(
    audit,
    b.next_action !== undefined ? String(b.next_action).slice(0, 200) : (cur.next_action || ''),
    b.assignee !== undefined ? String(b.assignee).slice(0, 50) : (cur.assignee || ''),
    stage,
    b.newsletter_consent !== undefined ? (b.newsletter_consent ? 1 : 0) : (cur.newsletter_consent || 0),
    cur.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 주차 · 업종 일정
// ---------------------------------------------------------------------------
router.get('/sales/week-plan', (req, res) => {
  const thisMon = mondayOf(new Date());
  const plan = {};
  for (const p of db.prepare('SELECT week_start, industry FROM week_plan').all()) plan[p.week_start] = p.industry;
  const weeks = [];
  for (let i = -2; i <= 9; i++) {
    const info = weekInfo(addDays(thisMon, i * 7));
    weeks.push({ ...info, industry: plan[info.start] || '', current: i === 0 });
  }
  res.json({ weeks, industries: INDUSTRIES });
});

router.put('/sales/week-plan', (req, res) => {
  const items = Array.isArray((req.body || {}).weeks) ? req.body.weeks : [];
  const up = db.prepare("INSERT INTO week_plan(week_start, industry) VALUES (?, ?) ON CONFLICT(week_start) DO UPDATE SET industry = excluded.industry, updated_at = datetime('now','localtime')");
  const del = db.prepare('DELETE FROM week_plan WHERE week_start = ?');
  let saved = 0;
  for (const w of items) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(w.start || ''))) continue;
    if (w.industry) { up.run(w.start, String(w.industry)); saved++; } else del.run(w.start);
  }
  res.json({ ok: true, saved });
});

// ---------------------------------------------------------------------------
// DB 현황 (업종 × 매체) — 스케줄 관리를 위한 리스트 준비 상태
// ---------------------------------------------------------------------------
router.get('/sales/db-summary', (req, res) => {
  const target = Number(getSetting('DB_TARGET_PER_WEEK', '100')) || 100;
  const sends = loadSends();
  const contacted = new Set(sends.filter((s) => s.status === 'sent').map((s) => s.email));
  const sets = blockedSets();
  const thisMon = mondayOf(new Date());
  const planByIndustry = {};
  for (const p of db.prepare('SELECT week_start, industry FROM week_plan WHERE week_start >= ? ORDER BY week_start').all(ymd(thisMon))) {
    (planByIndustry[p.industry] = planByIndustry[p.industry] || []).push(weekInfo(parseYmd(p.week_start)));
  }
  const platformKeys = PLATFORMS.map((p) => p.key);
  const blank = () => ({ total: 0, withEmail: 0, noEmail: 0, contacted: 0, blocked: 0, remaining: 0, byPlatform: {}, excel: 0, manual: 0 });
  const map = {};
  for (const ind of INDUSTRIES) map[ind] = blank();
  for (const c of db.prepare('SELECT name, website, email, industry, platform, source FROM companies').all()) {
    const ind = c.industry || '미분류';
    const m = map[ind] || (map[ind] = blank());
    m.total++;
    if (c.platform && platformKeys.includes(c.platform)) m.byPlatform[c.platform] = (m.byPlatform[c.platform] || 0) + 1;
    else if (c.source === 'excel') m.excel++;
    else m.manual++;
    if (!c.email) { m.noEmail++; continue; }
    m.withEmail++;
    if (contacted.has(normalizeEmail(c.email))) { m.contacted++; continue; }
    if (isBlocked(sets, c)) { m.blocked++; continue; }
    m.remaining++;
  }
  const rows = Object.entries(map).map(([industry, m]) => {
    const weeks = planByIndustry[industry] || [];
    let status = '여유';
    if (weeks.length && m.remaining < target) status = m.remaining === 0 ? '리스트 없음' : '보강 필요';
    else if (!weeks.length && m.total === 0) status = '미수집';
    else if (!weeks.length) status = '일정 미배정';
    return { industry, ...m, plannedWeeks: weeks.map((w) => w.label), nextWeekStart: weeks[0] ? weeks[0].start : '', status };
  });
  // 정리가 필요한 리스트: 일정이 잡힌 업종 중 리스트가 목표에 못 미치는 것(가까운 주차 순), 이메일 없는 업체가 많은 업종
  const todo = [];
  for (const r of rows.filter((x) => x.plannedWeeks.length).sort((a, b) => a.nextWeekStart.localeCompare(b.nextWeekStart))) {
    if (r.remaining < target) todo.push({ industry: r.industry, week: r.plannedWeeks[0], kind: 'list', need: target - r.remaining, have: r.remaining, message: `${r.plannedWeeks[0]} 발송 예정 — 발송 가능 ${r.remaining}건 / 목표 ${target}건, ${target - r.remaining}건 더 필요` });
  }
  for (const r of rows.filter((x) => x.noEmail > 0).sort((a, b) => b.noEmail - a.noEmail).slice(0, 8)) {
    todo.push({ industry: r.industry, week: r.plannedWeeks[0] || '', kind: 'email', need: r.noEmail, have: r.withEmail, message: `이메일이 없는 업체 ${r.noEmail}건 — 이메일을 채우면 발송 대상이 됩니다` });
  }
  if (map['미분류'] && map['미분류'].total) todo.push({ industry: '미분류', week: '', kind: 'industry', need: map['미분류'].total, have: 0, message: `업종이 지정되지 않은 업체 ${map['미분류'].total}건 — 업종을 지정해야 주차 일정에 포함됩니다` });
  const totals = rows.reduce((a, r) => { for (const k of ['total', 'withEmail', 'noEmail', 'contacted', 'blocked', 'remaining', 'excel', 'manual']) a[k] = (a[k] || 0) + r[k]; return a; }, {});
  totals.byPlatform = {};
  for (const r of rows) for (const [k, v] of Object.entries(r.byPlatform)) totals.byPlatform[k] = (totals.byPlatform[k] || 0) + v;
  res.json({ target, platforms: PLATFORMS.map((p) => ({ key: p.key, name: p.name })), rows, totals, todo });
});

router.put('/sales/db-target', (req, res) => {
  const n = Math.max(1, Math.min(100000, Number((req.body || {}).target) || 100));
  setSetting('DB_TARGET_PER_WEEK', n);
  res.json({ ok: true, target: n });
});

// ---------------------------------------------------------------------------
// 업종별 본문 양식
// ---------------------------------------------------------------------------
router.get('/sales/templates', (req, res) => {
  const custom = {};
  for (const r of db.prepare('SELECT key, subject, body FROM mail_templates').all()) custom[r.key] = r;
  res.json({
    templates: TEMPLATES.map((t) => ({
      key: t.key, name: t.name, industries: t.industries, draft: !!t.draft,
      subject: (custom[t.key] && custom[t.key].subject) || t.subject,
      body: (custom[t.key] && custom[t.key].body) || t.body,
      custom: !!custom[t.key],
    })),
    byIndustry: Object.fromEntries(INDUSTRIES.map((i) => [i, templateKeyForIndustry(i)])),
  });
});

router.put('/sales/templates/:key', (req, res) => {
  const t = TEMPLATES.find((x) => x.key === req.params.key);
  if (!t) return res.status(404).json({ error: '양식을 찾을 수 없습니다.' });
  const b = req.body || {};
  if (!String(b.body || '').trim()) return res.status(400).json({ error: '본문을 입력해 주세요.' });
  db.prepare("INSERT INTO mail_templates(key, subject, body) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET subject = excluded.subject, body = excluded.body, updated_at = datetime('now','localtime')")
    .run(t.key, String(b.subject || t.subject), String(b.body));
  res.json({ ok: true });
});

router.delete('/sales/templates/:key', (req, res) => {
  db.prepare('DELETE FROM mail_templates WHERE key = ?').run(req.params.key);
  res.json({ ok: true });
});

module.exports = router;
