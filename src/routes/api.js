// REST API 라우트 (로그인 필요)
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { db, UPLOAD_DIR, companyKeys, companyKeySet, normalizeDomain, normalizeEmail, splitEmails, blockedSets, isBlocked, getSetting, setSetting, deleteSetting, getConfig } = require('../db');
const { INDUSTRIES, PLATFORMS, CATEGORY_TREE, canonicalIndustry, industryForWebsite } = require('../categories');
const { parseWorkbook, toWorkbookBuffer } = require('../services/excel');
const { fetchSheetCsv } = require('../services/sheets');
const mailer = require('../services/mailer');
const collectors = require('../services/collectors');
const inbox = require('../services/inbox');

const router = express.Router();
router.use(require('./sales'));   // 세일즈 현황(대시보드·주차 일정·DB 현황·본문 양식) + 스키마 보강
const memUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
const docUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `${Date.now()}_${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = /\.(pdf|pptx?|docx?|xlsx?|png|jpe?g|zip)$/i.test(file.originalname);
    cb(ok ? null : new Error('pdf, ppt, pptx, doc, docx, xlsx, 이미지 파일만 업로드할 수 있습니다.'), ok);
  },
});

// multer 한글 파일명 보정 (latin1 -> utf8)
function fixName(name) {
  try { const fixed = Buffer.from(name, 'latin1').toString('utf8'); return /[�]/.test(fixed) ? name : fixed; } catch { return name; }
}

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ---------- 메타 ----------
router.get('/meta', (req, res) => {
  res.json({ industries: INDUSTRIES, platforms: PLATFORMS, categoryTree: CATEGORY_TREE, smtp: mailer.smtpStatus(), user: req.session.user });
});

// ---------- 대시보드 ----------
router.get('/dashboard', (req, res) => {
  const { from, to } = req.query;
  const where = [];
  const params = [];
  if (from) { where.push('s.created_at >= ?'); params.push(from + ' 00:00:00'); }
  if (to) { where.push('s.created_at <= ?'); params.push(to + ' 23:59:59'); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const byIndustry = db.prepare(`
    SELECT COALESCE(NULLIF(s.industry,''),'미분류') AS industry,
      SUM(CASE WHEN s.status='sent' THEN 1 ELSE 0 END) AS sent,
      SUM(CASE WHEN s.status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN s.status='skipped' THEN 1 ELSE 0 END) AS skipped,
      SUM(CASE WHEN s.status='sent' AND s.reply_status='회신' THEN 1 ELSE 0 END) AS replied,
      SUM(CASE WHEN s.status='sent' AND s.reply_status='관심' THEN 1 ELSE 0 END) AS interested,
      SUM(CASE WHEN s.status='sent' AND s.reply_status='미팅' THEN 1 ELSE 0 END) AS meeting,
      SUM(CASE WHEN s.status='sent' AND s.reply_status='거절' THEN 1 ELSE 0 END) AS rejected,
      SUM(CASE WHEN s.status='sent' AND s.reply_status='미응답' THEN 1 ELSE 0 END) AS noreply
    FROM sends s ${w}
    GROUP BY industry ORDER BY sent DESC`).all(...params);
  const totals = byIndustry.reduce((a, r) => {
    for (const k of ['sent', 'failed', 'skipped', 'replied', 'interested', 'meeting', 'rejected', 'noreply']) a[k] = (a[k] || 0) + (r[k] || 0);
    return a;
  }, {});
  const byKind = db.prepare(`SELECT c.kind, COUNT(*) AS campaigns, SUM(c.sent) AS sent, SUM(c.failed) AS failed, SUM(c.skipped) AS skipped FROM campaigns c GROUP BY c.kind`).all();
  const recent = db.prepare(`SELECT * FROM campaigns ORDER BY id DESC LIMIT 8`).all();
  const counts = {
    companies: db.prepare('SELECT COUNT(*) AS n FROM companies').get().n,
    companiesWithEmail: db.prepare("SELECT COUNT(*) AS n FROM companies WHERE email <> ''").get().n,
    blocked: db.prepare('SELECT COUNT(*) AS n FROM blocked').get().n,
    advertisers: db.prepare('SELECT COUNT(*) AS n FROM advertisers').get().n,
    references: db.prepare("SELECT COUNT(*) AS n FROM documents WHERE kind='reference'").get().n,
    newsletters: db.prepare("SELECT COUNT(*) AS n FROM documents WHERE kind='newsletter'").get().n,
    newInquiries: db.prepare("SELECT COUNT(*) AS n FROM inquiries WHERE status='신규'").get().n,
  };
  const daily = db.prepare(`SELECT substr(created_at,1,10) AS day, SUM(CASE WHEN status='sent' THEN 1 ELSE 0 END) AS sent,
    SUM(CASE WHEN status='sent' AND reply_status IN ('회신','관심','미팅') THEN 1 ELSE 0 END) AS replied
    FROM sends WHERE created_at >= date('now','-29 days') GROUP BY day ORDER BY day`).all();
  const companiesByIndustry = db.prepare(`SELECT COALESCE(NULLIF(industry,''),'미분류') AS industry, COUNT(*) AS n, SUM(CASE WHEN email<>'' THEN 1 ELSE 0 END) AS withEmail FROM companies GROUP BY industry ORDER BY n DESC`).all();
  res.json({ byIndustry, totals, byKind, recent, counts, daily, companiesByIndustry });
});

// ---------- 업체 DB (companies) ----------
router.get('/companies', (req, res) => {
  const { q = '', industry = '', platform = '', source = '', hasEmail = '', page = 1, size = 50 } = req.query;
  const where = [];
  const params = [];
  if (q) { where.push('(name LIKE ? OR email LIKE ? OR website LIKE ? OR note LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  if (industry) { where.push('industry = ?'); params.push(industry); }
  if (platform) { where.push('platform = ?'); params.push(platform); }
  if (source) { where.push('source = ?'); params.push(source); }
  if (hasEmail === '1') where.push("email <> ''");
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM companies ${w}`).get(...params).n;
  const limit = Math.min(500, Number(size) || 50);
  const offset = (Math.max(1, Number(page)) - 1) * limit;
  const rows = db.prepare(`SELECT * FROM companies ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  res.json({ total, rows, page: Number(page), size: limit });
});

router.post('/companies', (req, res) => {
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: '업체명은 필수입니다.' });
  const r = db.prepare(`INSERT INTO companies(name, website, domain, industry, category_mid, category_sub, email, phone, note, platform, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`)
    .run(b.name.trim(), b.website || '', normalizeDomain(b.website), industryForWebsite(b.website, canonicalIndustry(b.industry)), b.category_mid || '', b.category_sub || '', normalizeEmail(b.email), b.phone || '', b.note || '', b.platform || '');
  res.json({ id: Number(r.lastInsertRowid) });
});

router.put('/companies/:id', (req, res) => {
  const b = req.body || {};
  db.prepare(`UPDATE companies SET name=?, website=?, domain=?, industry=?, category_mid=?, category_sub=?, email=?, phone=?, note=?, platform=? WHERE id=?`)
    .run(b.name || '', b.website || '', normalizeDomain(b.website), industryForWebsite(b.website, canonicalIndustry(b.industry)), b.category_mid || '', b.category_sub || '', normalizeEmail(b.email), b.phone || '', b.note || '', b.platform || '', req.params.id);
  res.json({ ok: true });
});

router.delete('/companies/:id', (req, res) => {
  db.prepare('DELETE FROM companies WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

router.post('/companies/bulk-delete', (req, res) => {
  const ids = (req.body.ids || []).map(Number).filter(Boolean);
  const del = db.prepare('DELETE FROM companies WHERE id = ?');
  for (const id of ids) del.run(id);
  res.json({ ok: true, deleted: ids.length });
});

// 엑셀 업로드 -> 업체 등록 (업종 지정 가능, 파일의 업종 컬럼이 있으면 우선)
router.post('/companies/import', memUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일을 첨부해 주세요.' });
  const rows = parseWorkbook(req.file.buffer, { allSheets: req.body.allSheets === '1' });
  const defIndustry = canonicalIndustry(req.body.industry);
  const defMid = req.body.category_mid || '';
  const defSub = req.body.category_sub || '';
  const platform = req.body.platform || '';
  const useSheetAsIndustry = req.body.sheetAsIndustry === '1';
  // 중복: 업체명·웹사이트 주소·이메일 중 하나라도 이미 있으면 건너뛴다 (같은 파일 안의 중복도)
  const known = companyKeySet();
  const insert = db.prepare(`INSERT INTO companies(name, website, domain, industry, category_mid, category_sub, email, phone, note, platform, contact_name, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'excel')`);
  let added = 0, dup = 0;
  const byIndustry = {};     // 업종별 신규 등록 수 · 그중 이메일 보유 수
  const run = db.prepare('BEGIN'); run.run();
  try {
    for (const r of rows) {
      const emails = splitEmails(r.email);
      const email = emails[0] || '';
      const sheetInd = canonicalIndustry(r.sheet);
      const industry = industryForWebsite(r.website, canonicalIndustry(r.industry) || (useSheetAsIndustry && INDUSTRIES.includes(sheetInd) ? sheetInd : defIndustry));
      const domain = normalizeDomain(r.website);
      const keys = companyKeys({ name: r.name || email || domain, website: r.website, email: emails.join(', ') });
      if (keys.some((k) => known.has(k))) { dup++; continue; }
      for (const k of keys) known.add(k);
      const note = [r.note, emails.length > 1 ? `추가 이메일: ${emails.slice(1).join(', ')}` : ''].filter(Boolean).join(' / ');
      insert.run(r.name || email || domain, r.website || '', domain, industry, r.category_mid || defMid, r.category_sub || defSub, email, r.phone || '', note, r.platform || platform, r.contact_name || '');
      added++;
      const indKey = industry || '미분류';
      const stat = byIndustry[indKey] || (byIndustry[indKey] = { added: 0, withEmail: 0 });
      stat.added++;
      if (email) stat.withEmail++;
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  res.json({ parsed: rows.length, added, duplicated: dup, byIndustry });
}));

router.get('/companies/export', (req, res) => {
  const { industry = '' } = req.query;
  const rows = db.prepare(`SELECT name AS 업체명, website AS 웹사이트, industry AS 업종, category_mid AS 중분류, category_sub AS 소분류, email AS 이메일, phone AS 전화번호, note AS 특이사항, platform AS 플랫폼, source AS 출처, created_at AS 등록일 FROM companies ${industry ? 'WHERE industry = ?' : ''} ORDER BY id DESC`).all(...(industry ? [industry] : []));
  const buf = toWorkbookBuffer(rows, '업체DB');
  res.setHeader('Content-Disposition', `attachment; filename="companies_${industry || 'all'}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
});

// 템플릿 다운로드
router.get('/templates/companies', (req, res) => {
  const buf = toWorkbookBuffer([{ 업체명: '예시업체', 웹사이트: 'https://example.com', 업종: '뷰티', 중분류: '스킨케어', 소분류: '토너/스킨', 이메일: 'contact@example.com', 전화번호: '02-000-0000', 특이사항: '담당자 김OO' }], '업체DB');
  res.setHeader('Content-Disposition', 'attachment; filename="template_companies.xlsx"');
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
});

// ---------- DB 수집 작업 ----------
router.get('/collect/jobs', (req, res) => {
  res.json(db.prepare('SELECT * FROM collect_jobs ORDER BY id DESC LIMIT 50').all());
});
router.post('/collect/jobs', (req, res) => {
  const b = req.body || {};
  const platforms = Array.isArray(b.platforms) ? b.platforms : [b.platform].filter(Boolean);
  if (!platforms.length) return res.status(400).json({ error: '플랫폼을 선택해 주세요.' });
  const ids = [];
  for (const p of platforms) {
    const r = db.prepare('INSERT INTO collect_jobs(platform, industry, category_mid, category_sub, keyword) VALUES (?, ?, ?, ?, ?)')
      .run(p, b.industry || '', b.category_mid || '', b.category_sub || '', b.keyword || '');
    ids.push(Number(r.lastInsertRowid));
  }
  (async () => { for (const id of ids) await collectors.runJob(id); })();
  res.json({ ids });
});
router.delete('/collect/jobs/:id', (req, res) => {
  db.prepare('DELETE FROM collect_jobs WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// ---------- 레퍼런스 / 뉴스레터 문서 ----------
router.get('/documents', (req, res) => {
  const { kind = '', industry = '' } = req.query;
  const where = [], params = [];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (industry) { where.push('industry = ?'); params.push(industry); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  res.json(db.prepare(`SELECT * FROM documents ${w} ORDER BY id DESC`).all(...params));
});
router.post('/documents', (req, res, next) => {
  docUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: '파일을 첨부해 주세요.' });
    const b = req.body || {};
    const kind = b.kind === 'newsletter' ? 'newsletter' : 'reference';
    const original = fixName(req.file.originalname);
    const r = db.prepare('INSERT INTO documents(kind, industry, title, description, filename, stored, mime, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(kind, canonicalIndustry(b.industry) || '그외', b.title || original.replace(/\.[^.]+$/, ''), b.description || '', original, req.file.filename, req.file.mimetype, req.file.size);
    res.json({ id: Number(r.lastInsertRowid) });
  });
});
router.put('/documents/:id', (req, res) => {
  const b = req.body || {};
  db.prepare('UPDATE documents SET industry=?, title=?, description=? WHERE id=?').run(canonicalIndustry(b.industry) || '그외', b.title || '', b.description || '', req.params.id);
  res.json({ ok: true });
});
router.delete('/documents/:id', (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (d) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, d.stored)); } catch { /* ignore */ }
    db.prepare('DELETE FROM documents WHERE id = ?').run(d.id);
  }
  res.json({ ok: true });
});
router.get('/documents/:id/download', (req, res) => {
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).send('not found');
  res.download(path.join(UPLOAD_DIR, d.stored), d.filename);
});

// ---------- 메일 발송 ----------
router.get('/mail/smtp', (req, res) => res.json(mailer.smtpStatus()));
router.post('/mail/smtp/verify', wrap(async (req, res) => {
  const r = await mailer.verifySmtp();
  res.json({ ok: true, ...(r || {}) });
}));
// 오늘 발송 한도 사용량 (Brevo · Resend) 과 예약 대기 건수
router.get('/mail/quota', (req, res) => { const S = mailer.smtpConfig(); res.json({ ...mailer.quotaStatus(), gmail: { provider: S.provider, sentToday: mailer.gmailSentToday(S.provider), limit: S.dailyLimit }, nextScheduleAt: mailer.nextScheduleTime() }); });

// 업체 한 곳의 이메일 전부: 대표 이메일 + 등록 때 특이사항에 옮겨 둔 "추가 이메일: a@x.com, b@y.com"
function companyEmails(c) {
  const extra = /추가 이메일:\s*([^/]*)/.exec(c.note || '');
  return Array.from(new Set([...splitEmails(c.email), ...(extra ? splitEmails(extra[1]) : [])]));
}

// 수신 대상 미리보기: 업종/직접입력/기광고주 조합 -> 제외 적용 결과
function buildRecipients(b) {
  const list = [];
  if (b.target === 'industry' || b.target === 'both' || b.includeCompanies) {
    const where = ["email <> ''"], params = [];
    if (b.industry) { where.push('industry = ?'); params.push(canonicalIndustry(b.industry)); }
    if (b.platform) { where.push('platform = ?'); params.push(b.platform); }
    for (const c of db.prepare(`SELECT id, name, website, email, industry, contact_name, note FROM companies WHERE ${where.join(' AND ')}`).all(...params)) {
      for (const email of companyEmails(c)) list.push({ company_id: c.id, name: c.name, website: c.website, email, industry: c.industry, contact_name: c.contact_name || '' });
    }
  }
  // 뉴스레터 수신에 동의한 컨택 업체
  if (b.includeConsented) {
    for (const s of db.prepare("SELECT email, MAX(company_name) AS name, MAX(contact_name) AS contact_name, MAX(industry) AS industry FROM sends WHERE newsletter_consent = 1 GROUP BY email").all()) {
      list.push({ name: s.name, email: s.email, industry: s.industry || b.industry || '', contact_name: s.contact_name || '' });
    }
  }
  if (b.target === 'advertisers' || b.target === 'both' || b.includeAdvertisers) {
    for (const a of db.prepare("SELECT id, name, website, email, industry FROM advertisers WHERE email <> ''").all()) {
      for (const email of splitEmails(a.email)) list.push({ name: a.name, website: a.website, email, industry: a.industry || b.industry || '' });
    }
  }
  if (Array.isArray(b.companyIds) && b.companyIds.length) {
    const q = db.prepare('SELECT id, name, website, email, industry, contact_name, note FROM companies WHERE id = ?');
    for (const id of b.companyIds) { const c = q.get(id); if (c) for (const email of companyEmails(c)) list.push({ company_id: c.id, name: c.name, website: c.website, email, industry: c.industry, contact_name: c.contact_name || '' }); }
  }
  if (b.manual) {
    // 직접 입력한 주소: 업체 DB에 같은 이메일이 있으면 업체 정보(담당자 · 업종 · 웹사이트)를 이어 붙인다
    const byEmail = db.prepare('SELECT id, name, website, industry, contact_name FROM companies WHERE email = ? LIMIT 1');
    for (const m of parseManualRecipients(b.manual)) {
      const c = byEmail.get(normalizeEmail(m.email));
      list.push({
        company_id: c ? c.id : null,
        name: m.name || (c ? c.name : ''),
        website: c ? c.website : '',
        email: m.email,
        industry: (c && c.industry) || b.industry || '',
        contact_name: m.contact || (c ? c.contact_name || '' : ''),
      });
    }
  }
  return list;
}

// "메일 주소 대량 기입" 해석 — 한 줄에 한 업체. 지원 형식:
//   email  /  업체명 <email>  /  업체명, email  /  업체명 | 담당자 | email  /  엑셀에서 붙여넣은 탭 구분 줄
//   한 줄에 이메일이 여러 개면 각각 따로 등록한다
function parseManualRecipients(text) {
  const EMAIL = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi;
  const clean = (s) => String(s || '').replace(/[<>()\[\]"']/g, ' ').replace(/\s+/g, ' ').trim();
  const out = [];
  for (const raw of String(text || '').split(/[\r\n;]+/)) {
    const line = raw.trim();
    if (!line) continue;
    const emails = line.match(EMAIL) || [];
    if (!emails.length) continue;
    if (emails.length > 1) { for (const e of emails) out.push({ name: '', contact: '', email: e }); continue; }
    const angle = line.match(/^(.*)<\s*[^<>\s]+@[^<>\s]+\s*>\s*$/);
    if (angle) { out.push({ name: clean(angle[1].replace(/[,|\t]+\s*$/, '')), contact: '', email: emails[0] }); continue; }
    const cells = line.split(/\t|\||,/).map((c) => clean(c.replace(EMAIL, ' '))).filter(Boolean);
    out.push({ name: cells[0] || '', contact: cells[1] || '', email: emails[0] });
  }
  return out;
}

// 업종별 등록 업체의 이메일 목록 (메일 발송 화면의 자동 입력용)
router.get('/companies/emails', (req, res) => {
  const industry = canonicalIndustry(req.query.industry);
  const where = industry ? 'WHERE industry = ?' : '';
  const params = industry ? [industry] : [];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM companies ${where}`).get(...params).n;
  const seen = new Set();
  const rows = [];
  let companies = 0;
  for (const c of db.prepare(`SELECT name, email, contact_name, note FROM companies ${where ? where + " AND email <> ''" : "WHERE email <> ''"} ORDER BY name`).all(...params)) {
    let any = false;
    for (const e of companyEmails(c)) {            // 쉼표로 함께 적힌 추가 이메일도 한 줄씩
      if (seen.has(e)) continue;
      seen.add(e); any = true;
      rows.push({ name: c.name, email: e, contact_name: c.contact_name || '' });
    }
    if (any) companies++;
  }
  const withEmail = db.prepare(`SELECT COUNT(*) AS n FROM companies ${where ? where + " AND email <> ''" : "WHERE email <> ''"}`).get(...params).n;
  res.json({ industry, total, withEmail, noEmail: total - withEmail, companies, rows });
});

router.post('/mail/preview', (req, res) => {
  const b = req.body || {};
  const list = buildRecipients(b);
  const sets = blockedSets();
  const seen = new Set();
  const advNames = new Set(), advEmails = new Set(), advDomains = new Set();
  if (b.excludeAdvertisers) {
    for (const a of db.prepare('SELECT name, website, email FROM advertisers').all()) {
      if (a.name) advNames.add(a.name.replace(/\s+/g, '').toLowerCase());
      const d = normalizeDomain(a.website); if (d) advDomains.add(d);
      for (const e of splitEmails(a.email)) advEmails.add(e);
    }
  }
  let ok = 0, excluded = 0, dup = 0, invalid = 0;
  const sample = [];
  const excludedSample = [];
  for (const r of list) {
    const email = normalizeEmail(r.email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { invalid++; continue; }
    if (seen.has(email)) { dup++; continue; }
    seen.add(email);
    let reason = isBlocked(sets, { name: r.name, website: r.website, email });
    if (!reason && b.excludeAdvertisers) {
      const n = (r.name || '').replace(/\s+/g, '').toLowerCase(); const ed = email.split('@')[1];
      if ((n && advNames.has(n)) || advEmails.has(email) || (ed && advDomains.has(ed))) reason = '기광고주';
    }
    if (reason) { excluded++; if (excludedSample.length < 30) excludedSample.push({ ...r, email, reason }); }
    else { ok++; if (sample.length < 30) sample.push({ ...r, email }); }
  }
  res.json({ total: list.length, ok, excluded, duplicated: dup, invalid, sample, excludedSample });
});

router.post('/mail/send', wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.subject) return res.status(400).json({ error: '메일 제목을 입력해 주세요.' });
  let document = null;
  if (b.documentId) {
    document = db.prepare('SELECT * FROM documents WHERE id = ?').get(b.documentId);
    if (!document) return res.status(400).json({ error: '선택한 레퍼런스/뉴스레터를 찾을 수 없습니다.' });
  }
  const attachFile = !!b.attachFile && !!document;
  if (attachFile) { const problem = mailer.attachProblem(document); if (problem) return res.status(400).json({ error: problem }); }
  // 예약 발송: 'YYYY-MM-DDTHH:mm' (한국 시간). 비우면 바로 보낸다
  let scheduleAt = null;
  if (b.scheduleAt) {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(String(b.scheduleAt));
    if (!m) return res.status(400).json({ error: '예약 시각 형식이 잘못되었습니다.' });
    scheduleAt = `${m[1]} ${m[2]}:${m[3]}:00`;
    const now = db.prepare("SELECT datetime('now','localtime') AS t").get().t;
    if (scheduleAt <= now) return res.status(400).json({ error: '예약 시각은 지금보다 뒤여야 합니다.' });
  }
  const recipients = buildRecipients(b);
  if (!recipients.length) return res.status(400).json({ error: '수신 대상이 없습니다.' });
  const kind = b.kind === 'newsletter' ? 'newsletter' : 'reference';
  const result = mailer.createCampaign({
    kind, industry: b.industry || (document ? document.industry : ''), document,
    senderName: b.senderName, senderEmail: b.senderEmail, subject: b.subject, body: b.body,
    recipients, excludeAdvertisers: !!b.excludeAdvertisers, adMark: !!b.adMark, attachFile,
  });
  if (result.total === 0) return res.status(400).json({ error: '제외 처리 후 발송 가능한 대상이 없습니다.', ...result });
  if (scheduleAt) mailer.scheduleCampaign(result.id, scheduleAt);
  else mailer.runCampaign(result.id);
  res.json({ ...result, scheduleAt, quota: mailer.quotaStatus() });
}));

router.post('/mail/test', wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.to) return res.status(400).json({ error: '테스트 수신 주소를 입력해 주세요.' });
  const document = b.documentId ? db.prepare('SELECT * FROM documents WHERE id = ?').get(b.documentId) : null;
  const r = await mailer.sendTestMail({ to: b.to, subject: b.subject || '(제목 없음)', body: b.body || '', document, senderName: b.senderName, adMark: !!b.adMark, via: b.via, attachFile: !!b.attachFile });
  res.json({ ok: true, ...r });
}));

// 본문 미리보기: 치환·자료 링크·하단 문구가 들어간 실제 HTML
router.post('/mail/render', (req, res) => {
  const b = req.body || {};
  const document = b.documentId ? db.prepare('SELECT * FROM documents WHERE id = ?').get(b.documentId) : null;
  const mc = mailer.mailConfig();
  const c = mailer.buildContent({ subject: b.subject || '', body: b.body || '', sender_name: b.senderName || mc.fromName, ad_mark: b.adMark ? 1 : 0, attach_file: b.attachFile ? 1 : 0 },
    { id: 0, email: 'sample@example.com', company_name: b.sampleCompany || '예시브랜드', contact_name: b.sampleContact || '김담당', industry: b.industry || '' }, document, mc);
  res.json({ ...c, attachment: c.attachment ? { filename: c.attachment.filename, size: c.attachment.size } : null });
});

router.get('/mail/campaigns', (req, res) => {
  const { kind = '' } = req.query;
  res.json(db.prepare(`SELECT * FROM campaigns ${kind ? 'WHERE kind = ?' : ''} ORDER BY id DESC LIMIT 200`).all(...(kind ? [kind] : [])));
});
router.get('/mail/campaigns/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const sends = db.prepare('SELECT * FROM sends WHERE campaign_id = ? ORDER BY id').all(c.id);
  res.json({ campaign: c, sends, gmailSentToday: mailer.gmailSentToday() });
});
// 반송·수신거부로 실패한 주소는 다시 보내면 발신 평판만 떨어지므로 재발송 대상에서 뺀다
const RETRYABLE_FAILED = "status='failed' AND error NOT LIKE '반송%' AND error NOT LIKE '%수신거부%' AND unsubscribed_at IS NULL";
router.post('/mail/campaigns/:id/retry', (req, res) => {
  const id = Number(req.params.id);
  const n = db.prepare(`UPDATE sends SET status='queued', error='' WHERE campaign_id = ? AND ${RETRYABLE_FAILED}`).run(id).changes;
  db.prepare("UPDATE campaigns SET failed = MAX(0, failed - ?), status = 'queued', error = '' WHERE id = ?").run(n, id);
  mailer.runCampaign(id);
  res.json({ ok: true, requeued: n });
});
// 오류로 멈춘 캠페인의 남은 대기 건만 이어서 보낸다 (실패 건은 건드리지 않는다)
router.post('/mail/campaigns/:id/resume', (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(id);
  if (!c) return res.status(404).json({ error: 'not found' });
  const queued = db.prepare("SELECT COUNT(*) n FROM sends WHERE campaign_id = ? AND status = 'queued'").get(id).n;
  if (!queued) return res.status(400).json({ error: '이어 보낼 대기 건이 없습니다.' });
  if (c.status !== 'sending') { db.prepare("UPDATE campaigns SET status = 'queued', error = '' WHERE id = ?").run(id); mailer.runCampaign(id); }
  res.json({ ok: true, queued });
});
// 이미 만든 캠페인의 아직 안 나간 건(대기·예약)에 자료를 파일로 첨부하거나, 첨부를 뺀다 (이미 보낸 건은 그대로)
router.post('/mail/campaigns/:id/attach', (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  if (!c) return res.status(404).json({ error: '캠페인이 없습니다.' });
  if (c.status === 'sending') return res.status(409).json({ error: '발송 중인 캠페인은 바꿀 수 없습니다. 끝나거나 예약 상태일 때 바꿔 주세요.' });
  const b = req.body || {};
  const documentId = b.documentId ? Number(b.documentId) : null;
  const doc = documentId ? db.prepare('SELECT * FROM documents WHERE id = ?').get(documentId) : null;
  if (documentId && !doc) return res.status(400).json({ error: '자료를 찾을 수 없습니다.' });
  const attach = doc && b.attach !== false ? 1 : 0;
  if (attach) { const problem = mailer.attachProblem(doc); if (problem) return res.status(400).json({ error: problem }); }
  db.prepare('UPDATE campaigns SET document_id = ?, document_title = ?, attach_file = ? WHERE id = ?').run(doc ? doc.id : null, doc ? doc.title : '', attach, id);
  res.json({ ok: true, documentId: doc ? doc.id : null, attach_file: attach });
});
// 예약 시각 변경: 안 나간 예약 건을 정한 시각('YYYY-MM-DD HH:mm')으로 옮긴다. 그 시각에 하루 상한만큼 나가고, 넘치는 건은 다음 날 오전 발송 시각부터 이어서
router.post('/mail/campaigns/:id/reschedule', (req, res) => {
  const id = Number(req.params.id);
  const c = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(id);
  if (!c) return res.status(404).json({ error: '캠페인이 없습니다.' });
  if (c.status === 'sending') return res.status(409).json({ error: '발송 중인 캠페인은 예약 시각을 바꿀 수 없습니다. 이번 묶음이 끝난 뒤 다시 시도해 주세요.' });
  const when = String((req.body && req.body.when) || '').trim().replace('T', ' ');
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(when)) return res.status(400).json({ error: '예약 시각 형식이 잘못되었습니다. (예: 2026-12-08 09:00)' });
  const at = when.length === 16 ? when + ':00' : when;
  const n = db.prepare("UPDATE sends SET status = 'scheduled', scheduled_at = ? WHERE campaign_id = ? AND status IN ('scheduled', 'held')").run(at, id).changes;
  if (!n) return res.status(400).json({ error: '예약된 건이 없습니다.' });
  mailer.finishCampaign(id);
  res.json({ ok: true, scheduled: n, scheduledAt: at });
});
// 예약 건을 지금 바로 발송 (오늘 남은 한도 안에서 나가고, 넘치는 건은 다음 날 오전 발송 시각부터 이어서)
router.post('/mail/campaigns/:id/run-now', (req, res) => {
  const n = db.prepare("UPDATE sends SET status='queued', scheduled_at=NULL WHERE campaign_id = ? AND status IN ('scheduled', 'held')").run(req.params.id).changes;
  if (n) mailer.runCampaign(Number(req.params.id));
  res.json({ ok: true, queued: n });
});
router.delete('/mail/campaigns/:id', (req, res) => {
  db.prepare('DELETE FROM campaigns WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});
// 발송 건별 회신 상태 업데이트
router.put('/mail/sends/:id', (req, res) => {
  const b = req.body || {};
  const allowed = ['미응답', '회신', '거절', '관심', '미팅'];
  if (!allowed.includes(b.reply_status)) return res.status(400).json({ error: '상태값 오류' });
  db.prepare("UPDATE sends SET reply_status = ?, reply_memo = ?, replied_at = CASE WHEN ? = '미응답' THEN NULL ELSE datetime('now','localtime') END WHERE id = ?")
    .run(b.reply_status, b.reply_memo || '', b.reply_status, req.params.id);
  res.json({ ok: true });
});
router.post('/mail/sends/bulk-status', (req, res) => {
  const b = req.body || {};
  const ids = (b.ids || []).map(Number).filter(Boolean);
  const upd = db.prepare("UPDATE sends SET reply_status = ?, replied_at = CASE WHEN ? = '미응답' THEN NULL ELSE datetime('now','localtime') END WHERE id = ?");
  for (const id of ids) upd.run(b.reply_status, b.reply_status, id);
  res.json({ ok: true, updated: ids.length });
});
router.get('/mail/campaigns/:id/export', (req, res) => {
  const rows = db.prepare('SELECT company_name AS 업체명, contact_name AS 담당자, email AS 이메일, industry AS 업종, status AS 발송상태, provider AS 발송사, error AS 비고, reply_status AS 회신상태, reply_memo AS 회신메모, sent_at AS 발송시각, delivered_at AS 전달확인, opened_at AS 자료열람, scheduled_at AS 예약시각 FROM sends WHERE campaign_id = ? ORDER BY id').all(req.params.id);
  const buf = toWorkbookBuffer(rows, '발송내역');
  res.setHeader('Content-Disposition', `attachment; filename="campaign_${req.params.id}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
});

// ---------- 관리: 영업정지(blocked) ----------
router.get('/blocked', (req, res) => {
  const { q = '', page = 1, size = 100 } = req.query;
  const w = q ? 'WHERE name LIKE ? OR website LIKE ? OR email LIKE ?' : '';
  const params = q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM blocked ${w}`).get(...params).n;
  const limit = Math.min(500, Number(size) || 100);
  const rows = db.prepare(`SELECT * FROM blocked ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, (Math.max(1, Number(page)) - 1) * limit);
  res.json({ total, rows });
});
router.post('/blocked', (req, res) => {
  const b = req.body || {};
  if (!b.name && !b.email && !b.website) return res.status(400).json({ error: '업체명, 이메일, 웹사이트 중 하나는 입력해 주세요.' });
  const r = db.prepare('INSERT INTO blocked(name, website, email, phone, reason, registered_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(b.name || b.email || b.website, b.website || '', b.email || '', b.phone || '', b.reason || '', b.registered_at || new Date().toISOString().slice(0, 10));
  res.json({ id: Number(r.lastInsertRowid) });
});
router.delete('/blocked/:id', (req, res) => { db.prepare('DELETE FROM blocked WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
router.post('/blocked/bulk-delete', (req, res) => {
  const del = db.prepare('DELETE FROM blocked WHERE id = ?');
  for (const id of (req.body.ids || [])) del.run(Number(id));
  res.json({ ok: true });
});
router.post('/blocked/import', memUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일을 첨부해 주세요.' });
  const rows = parseWorkbook(req.file.buffer);
  const today = new Date().toISOString().slice(0, 10);
  const items = [];
  for (const r of rows) {
    const reason = r.reason || r.note;
    items.push({ name: r.name, website: r.website, email: r.email, phone: r.phone, reason, registered_at: today });
    // 머리글 없는 도메인 목록에서 옆 열에 따로 적힌 도메인도 한 건씩 등록
    for (const w of r.extraWebsites || []) items.push({ website: w, reason, registered_at: today });
  }
  const { added, skipped } = importBlockedRows(items);
  res.json({ parsed: rows.length, added, skipped });
}));
// 영업정지 일괄 등록. 업체명이 비면 도메인(또는 이메일)을 이름으로 쓴다.
// 중복 판단: 이 행이 막는 업체명·도메인·이메일이 이미 모두 등록돼 있을 때만 건너뛴다
// (업체명만 보면 '판촉물'처럼 분류가 같은 여러 도메인이 첫 건만 들어간다)
function importBlockedRows(items) {
  const keyName = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const domainsOf = (w) => String(w || '').split(/\s+/).map(normalizeDomain).filter((d) => d && d.includes('.'));
  const names = new Set(), domains = new Set(), emails = new Set();
  for (const r of db.prepare('SELECT name, website, email FROM blocked').all()) {
    if (r.name) names.add(keyName(r.name));
    domainsOf(r.website).forEach((d) => domains.add(d));
    splitEmails(r.email).forEach((e) => emails.add(e));
  }
  const insert = db.prepare('INSERT INTO blocked(name, website, email, phone, reason, registered_at) VALUES (?, ?, ?, ?, ?, ?)');
  let added = 0, skipped = 0;
  db.prepare('BEGIN').run();
  try {
    for (const it of items) {
      const realName = String(it.name || '').trim();
      const ds = domainsOf(it.website), es = splitEmails(it.email);
      const name = realName || ds[0] || es[0] || String(it.website || '').trim();
      if (!name) continue;
      const isNew = (realName && !names.has(keyName(realName))) || ds.some((d) => !domains.has(d)) || es.some((e) => !emails.has(e))
        || (!realName && !ds.length && !es.length && !names.has(keyName(name)));
      if (!isNew) { skipped++; continue; }
      insert.run(name, it.website || '', it.email || '', it.phone || '', it.reason || '', it.registered_at || '');
      names.add(keyName(name)); ds.forEach((d) => domains.add(d)); es.forEach((e) => emails.add(e));
      added++;
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  return { added, skipped };
}
router.post('/blocked/sync-sheet', wrap(async (req, res) => {
  const url = req.body.url || getConfig('BLOCKED_SHEET_CSV');
  const rows = await fetchSheetCsv(url);
  // 헤더: 업체명 | 사이트주소(연락처 혼합) | 등록일
  const items = [];
  for (let i = 0; i < rows.length; i++) {
    const [name, info = '', date = ''] = rows[i];
    if (!name || /업체명/.test(name)) continue;
    const emails = splitEmails(info);
    const urls = (info.replace(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi, ' ').match(/(?:https?:\/\/)?(?:www\.)?[a-z0-9\-]+(?:\.[a-z0-9\-]+)+(?:\/[^\s,]*)?/gi) || []);
    const phones = (info.match(/(?:0\d{1,2}|1\d{3})[\s\-]?\d{3,4}[\s\-]?\d{4}/g) || []);
    items.push({ name, website: urls.join(' '), email: emails.join(' '), phone: phones.join(' '), registered_at: date });
  }
  const { added } = importBlockedRows(items);
  res.json({ fetched: items.length, added });
}));

// ---------- 관리: 기광고주(advertisers) ----------
router.get('/advertisers', (req, res) => {
  const { q = '' } = req.query;
  const w = q ? 'WHERE name LIKE ? OR website LIKE ? OR email LIKE ?' : '';
  const params = q ? [`%${q}%`, `%${q}%`, `%${q}%`] : [];
  res.json(db.prepare(`SELECT * FROM advertisers ${w} ORDER BY name`).all(...params));
});
router.post('/advertisers', (req, res) => {
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: '업체명은 필수입니다.' });
  const r = db.prepare('INSERT INTO advertisers(name, website, email, industry, note) VALUES (?, ?, ?, ?, ?)').run(b.name, b.website || '', splitEmails(b.email).join(', '), canonicalIndustry(b.industry), b.note || '');
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/advertisers/:id', (req, res) => {
  const b = req.body || {};
  db.prepare('UPDATE advertisers SET name=?, website=?, email=?, industry=?, note=? WHERE id=?').run(b.name || '', b.website || '', splitEmails(b.email).join(', '), canonicalIndustry(b.industry), b.note || '', req.params.id);
  res.json({ ok: true });
});
router.delete('/advertisers/:id', (req, res) => { db.prepare('DELETE FROM advertisers WHERE id = ?').run(req.params.id); res.json({ ok: true }); });
// 같은 이름이 이미 있으면 새로 넣지 않고, 시트에 있는 이메일 중 빠진 것만 그 업체에 덧붙인다
function importAdvertiserRows(items) {
  const exists = db.prepare("SELECT id, email FROM advertisers WHERE lower(replace(name,' ','')) = ?");
  const insert = db.prepare('INSERT INTO advertisers(name, website, email, industry, note) VALUES (?, ?, ?, ?, ?)');
  const setEmail = db.prepare('UPDATE advertisers SET email = ? WHERE id = ?');
  let added = 0, updated = 0;
  db.prepare('BEGIN').run();
  try {
    for (const it of items) {
      const name = (it.name || '').trim(); if (!name) continue;
      const emails = splitEmails(it.email);
      const old = exists.get(name.replace(/\s+/g, '').toLowerCase());
      if (old) {
        const merged = Array.from(new Set([...splitEmails(old.email), ...emails]));
        if (merged.length > splitEmails(old.email).length) { setEmail.run(merged.join(', '), old.id); updated++; }
        continue;
      }
      insert.run(name, (it.website || '').trim(), emails.join(', '), canonicalIndustry(it.industry), it.note || '');
      added++;
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  return { added, updated };
}
router.post('/advertisers/import', memUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: '파일을 첨부해 주세요.' });
  const rows = parseWorkbook(req.file.buffer);
  const { added, updated } = importAdvertiserRows(rows);
  res.json({ parsed: rows.length, added, updated });
}));
router.post('/advertisers/sync-sheet', wrap(async (req, res) => {
  const url = req.body.url || getConfig('ADVERTISER_SHEET_CSV');
  const rows = await fetchSheetCsv(url);
  const items = [];
  for (const r of rows) {
    // 시트 구조: (빈칸) | 업체명 | 웹사이트 주소 | (이메일)
    const cells = r.map(c => String(c || '').trim());
    const nonEmpty = cells.filter(Boolean);
    if (!nonEmpty.length) continue;
    const name = cells[1] || cells[0];
    if (!name || /업체명/.test(name)) continue;
    const website = cells.find((c, i) => i > 0 && /\.[a-z]{2,}/i.test(c) && !c.includes('@') && c !== name) || '';
    const email = splitEmails(cells.join(' ')).join(', ');          // 한 칸에 쉼표로 여러 개면 모두 저장한다
    items.push({ name, website, email });
  }
  const { added, updated } = importAdvertiserRows(items);
  res.json({ fetched: items.length, added, updated });
}));

// ---------- 관리: 고객 문의/진단 신청 ----------
router.get('/inquiries', (req, res) => {
  const { status = '', q = '' } = req.query;
  const where = [], params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  if (q) { where.push('(company LIKE ? OR name LIKE ? OR email LIKE ? OR message LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(`SELECT * FROM inquiries ${w} ORDER BY CASE status WHEN '신규' THEN 0 WHEN '처리중' THEN 1 ELSE 2 END, id DESC LIMIT 500`).all(...params);
  const newCount = db.prepare("SELECT COUNT(*) AS n FROM inquiries WHERE status = '신규'").get().n;
  const latestId = db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM inquiries').get().id;
  res.json({ rows, newCount, latestId });
});
router.post('/inquiries', (req, res) => {
  const b = req.body || {};
  if (!b.company && !b.name && !b.email) return res.status(400).json({ error: '업체명/담당자/이메일 중 하나는 입력해 주세요.' });
  const r = db.prepare('INSERT INTO inquiries(type, company, name, email, phone, industry, message, source, status, assignee, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(b.type || '문의', b.company || '', b.name || '', normalizeEmail(b.email), b.phone || '', b.industry || '', b.message || '', 'manual', b.status || '신규', b.assignee || '', b.memo || '');
  res.json({ id: Number(r.lastInsertRowid) });
});
router.put('/inquiries/:id', (req, res) => {
  const b = req.body || {};
  const cur = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: 'not found' });
  db.prepare("UPDATE inquiries SET type=?, company=?, name=?, email=?, phone=?, industry=?, message=?, status=?, assignee=?, memo=?, updated_at=datetime('now','localtime') WHERE id=?")
    .run(b.type ?? cur.type, b.company ?? cur.company, b.name ?? cur.name, b.email !== undefined ? normalizeEmail(b.email) : cur.email, b.phone ?? cur.phone, b.industry ?? cur.industry, b.message ?? cur.message, b.status ?? cur.status, b.assignee ?? cur.assignee, b.memo ?? cur.memo, cur.id);
  res.json({ ok: true });
});
router.delete('/inquiries/:id', (req, res) => { db.prepare('DELETE FROM inquiries WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

// ---------- 관리: API / 연동 설정 ----------
const SETTING_FIELDS = [
  // 발송 경로
  { key: 'MAIL_PROVIDER', group: 'provider', label: '발송 경로 (hiworks = 하이웍스 회사 메일 · gmail = Gmail · api = Brevo+Resend)', secret: false, def: 'api' },
  // 주 발송: Brevo · Resend (HTTPS API)
  { key: 'BREVO_API_KEY', group: 'api', label: 'Brevo API 키 (xkeysib-…)', secret: true },
  { key: 'BREVO_DAILY_LIMIT', group: 'api', label: 'Brevo 하루 발송 한도 (무료 300)', secret: false, def: '300' },
  { key: 'RESEND_API_KEY', group: 'api', label: 'Resend API 키 (re_…)', secret: true },
  { key: 'RESEND_DAILY_LIMIT', group: 'api', label: 'Resend 하루 발송 한도 (무료 100)', secret: false, def: '100' },
  { key: 'MAIL_SCHEDULE_HOUR', group: 'api', label: '한도 초과분을 다음 날 보내는 시각 (0~23시)', secret: false, def: '9' },
  { key: 'MAIL_DRY_RUN', group: 'api', label: '모의 발송 (true면 실제로 보내지 않고 성공 처리 — 화면·흐름 점검용)', secret: false, def: 'false' },
  // 발송 정보 (모든 경로 공통)
  { key: 'MAIL_FROM', group: 'mail', label: '공식 발송 주소 (도메인 인증된 주소)', secret: false, def: 'contact@weplatform.kr' },
  { key: 'MAIL_FROM_NAME', group: 'mail', label: '발송자 표시 이름', secret: false, def: '위플랫폼' },
  { key: 'MAIL_REPLY_TO', group: 'mail', label: '회신 받을 주소 (비우면 발송 주소)', secret: false, def: 'contact@weplatform.kr' },
  { key: 'PUBLIC_URL', group: 'mail', label: '사이트 공개 주소 (자료 링크 · 수신거부 링크에 사용)', secret: false, def: 'https://sendmail.weplatform.kr' },
  { key: 'MAIL_FOOTER', group: 'mail', label: '메일 하단 발신자 정보 (정보통신망법: 상호 · 연락처 · 주소)', secret: false, def: '위플랫폼 (Weplatform) · contact@weplatform.kr · https://weplatform.net' },
  // 수신: Gmail IMAP (하이웍스 contact@ → Gmail 자동 전달) + Gmail SMTP 보조 발송
  { key: 'INBOX_PROVIDER', group: 'inbox', label: '회신 받은편지함 (gmail 또는 hiworks)', secret: false, def: 'gmail' },
  { key: 'GMAIL_USER', group: 'gmail', label: 'Gmail 계정 (수신 IMAP · 보조 발송)', secret: false },
  { key: 'GMAIL_APP_PASSWORD', group: 'gmail', label: 'Gmail 앱 비밀번호 (16자리)', secret: true },
  { key: 'GMAIL_SAFE_MODE', group: 'gmail', label: '분산 발송 (Gmail·하이웍스 공통. true = 한 통씩 분 단위로 나눠 보냄 · false = 묶음 발송)', secret: false, def: 'true' },
  { key: 'GMAIL_DAILY_LIMIT', group: 'gmail', label: 'Gmail 하루 발송 상한 (넘는 건은 다음 날 오전 9시부터)', secret: false, def: '500' },
  { key: 'GMAIL_SEND_END_HOUR', group: 'gmail', label: '하루 발송 종료 시각 (시, 이후에는 다음 날 오전으로)', secret: false, def: '20' },
  { key: 'GMAIL_MIN_DELAY_SEC', group: 'gmail', label: '분산 발송 최소 간격 (초)', secret: false, def: '20' },
  { key: 'GMAIL_MAX_DELAY_SEC', group: 'gmail', label: '분산 발송 최대 간격 (초)', secret: false, def: '180' },
  { key: 'INBOX_POLL_MINUTES', group: 'inbox', label: '자동 수신 확인 간격 (분, 0이면 끔)', secret: false, def: '5' },
  { key: 'INBOX_STORE_ALL', group: 'inbox', label: '회신·반송·문의 외의 받은 메일도 수신함에 기록 (true / false)', secret: false, def: 'false' },
  // 웹훅
  { key: 'WEBHOOK_TOKEN', group: 'webhook', label: '웹훅 비밀 토큰 (Brevo·Resend 웹훅 주소의 ?token= 값)', secret: true },
  // 하이웍스 (회사 메일 발송)
  { key: 'SMTP_HOST', group: 'hiworks', label: '보내는 서버 (SMTP)', secret: false, def: 'smtps.hiworks.com' },
  { key: 'SMTP_PORT', group: 'hiworks', label: 'SMTP 포트', secret: false, def: '465' },
  { key: 'SMTP_SECURE', group: 'hiworks', label: 'SSL/TLS 사용 (true/false)', secret: false, def: 'true' },
  { key: 'SMTP_USER', group: 'hiworks', label: '하이웍스 로그인 아이디 (계정 전체 주소)', secret: false },
  { key: 'SMTP_PASS', group: 'hiworks', label: '하이웍스 비밀번호 (메일 전용 비밀번호)', secret: true },
  { key: 'SMTP_DAILY_LIMIT', group: 'hiworks', label: '하이웍스 하루 발송 상한 (넘는 건은 다음 날 오전 9시부터)', secret: false, def: '300' },
  { key: 'POP3_HOST', group: 'hiworks', label: '받는 서버 (POP3)', secret: false, def: 'pop3s.hiworks.com' },
  { key: 'POP3_PORT', group: 'hiworks', label: 'POP3 포트 (SSL)', secret: false, def: '995' },
  { key: 'POP3_USER', group: 'hiworks', label: '수신 아이디 (비우면 위 로그인 아이디 사용)', secret: false },
  { key: 'POP3_PASS', group: 'hiworks', label: '수신 비밀번호 (비우면 위 비밀번호 사용)', secret: true },
  // Gmail SMTP 보조 발송용 (Render에서는 중계 Worker 필요)
  { key: 'MAIL_CONCURRENCY', group: 'relay', label: 'SMTP 동시 접속 수 (1~10)', secret: false, def: '8' },
  { key: 'MAIL_SEND_INTERVAL_MS', group: 'relay', label: 'SMTP 발송 간격 (ms, 직접 접속할 때만)', secret: false, def: '200' },
  { key: 'MAIL_RELAY_URL', group: 'relay', label: '중계 서버 주소 (Gmail·하이웍스 SMTP용. 비우면 데이터 보관소 주소 DATA_STORE_URL을 그대로 사용)', secret: false },
  { key: 'MAIL_RELAY_SECRET', group: 'relay', label: '중계 비밀키 (Worker의 RELAY_SECRET. 비우면 DATA_STORE_SECRET을 그대로 사용)', secret: true },
  // 그 외 연동
  { key: 'NAVER_CLIENT_ID', group: 'naver', label: '네이버 Client ID', secret: false },
  { key: 'NAVER_CLIENT_SECRET', group: 'naver', label: '네이버 Client Secret', secret: true },
  { key: 'BLOCKED_SHEET_CSV', group: 'sheets', label: '영업정지 리스트 시트 CSV URL', secret: false },
  { key: 'ADVERTISER_SHEET_CSV', group: 'sheets', label: '기광고주 시트 CSV URL', secret: false },
  // 회신 → 구글 시트(인입광고주 리스트) 자동 정리
  { key: 'REPLY_SHEET_WEBAPP_URL', group: 'replysheet', label: 'Apps Script 웹 앱 URL (…/exec)', secret: false },
  { key: 'REPLY_SHEET_TOKEN', group: 'replysheet', label: '웹앱 비밀 토큰 (코드의 TOKEN 값)', secret: true },
  { key: 'REPLY_SHEET_KINDS', group: 'replysheet', label: '올릴 메일 종류 (reply 또는 reply,inquiry)', secret: false, def: 'reply' },
  { key: 'REPLY_SHEET_URL', group: 'replysheet', label: '스프레드시트 링크 (표시용)', secret: false, def: 'https://docs.google.com/spreadsheets/d/1JNVXrgs1R47ToWo0czofYJh2XONHjfyeH0e4mx8PVUo' },
];
const MASK = '********';
function maskValue(v) { if (!v) return ''; return v.length > 4 ? MASK + v.slice(-4) : MASK; }

router.get('/settings', (req, res) => {
  const out = SETTING_FIELDS.map(f => {
    const dbv = getSetting(f.key);
    const envv = process.env[f.key] || '';
    const effective = (dbv !== null && dbv !== '') ? dbv : envv;
    const source = (dbv !== null && dbv !== '') ? 'db' : (envv ? 'env' : 'none');
    return { ...f, value: f.secret ? maskValue(effective) : effective, set: !!effective, source };
  });
  const st = mailer.mailStatus();
  const hooks = require('../services/webhooks');
  res.json({ fields: out, mask: MASK, smtp: st, inbox: inbox.inboxStatus(), webhooks: hooks.webhookToken() ? { brevo: `${st.publicUrl}/api/webhooks/brevo?token=${hooks.webhookToken()}`, resend: `${st.publicUrl}/api/webhooks/resend?token=${hooks.webhookToken()}` } : null });
});

// 웹훅 토큰 새로 만들기 (Brevo·Resend 대시보드의 웹훅 주소도 함께 바꿔야 한다)
router.post('/settings/webhook-token', (req, res) => {
  const token = crypto.randomBytes(18).toString('base64url');
  setSetting('WEBHOOK_TOKEN', token);
  res.json({ ok: true });
});

router.post('/settings/test-brevo', wrap(async (req, res) => res.json({ ok: true, ...(await mailer.verifyProvider('brevo')) })));
router.post('/settings/test-resend', wrap(async (req, res) => res.json({ ok: true, ...(await mailer.verifyProvider('resend')) })));
router.post('/settings/test-gmail-send', wrap(async (req, res) => {
  const SMTP = mailer.smtpConfig();
  if (!SMTP.user || !SMTP.pass) throw new Error('Gmail 계정과 앱 비밀번호를 먼저 저장해 주세요.');
  await mailer.verifyProvider('gmail');
  res.json({ ok: true, mode: SMTP.relayUrl ? 'relay' : 'direct' });
}));

// API 관리에 저장된 값을 모두 지운다 (화면에서 저장한 값만 지워지며 환경변수·발송 내역·업체 DB는 그대로).
// seed: 지운 뒤 채워 둘 값 (비밀번호는 넣지 않는다)
function resetApiSettings(seed = {}) {
  const keys = [...SETTING_FIELDS.map((f) => f.key), 'GMAIL_IMAP_STATE', 'INBOX_LAST_CHECK', 'INBOX_LAST_RESULT', 'REPLY_SHEET_LAST_RESULT'];
  for (const k of keys) deleteSetting(k);
  for (const [k, v] of Object.entries(seed)) setSetting(k, v);
  return keys.length;
}
router.resetApiSettings = resetApiSettings;
router.post('/settings/reset', (req, res) => {
  const n = resetApiSettings();
  res.json({ ok: true, cleared: n });
});

router.put('/settings', (req, res) => {
  const b = req.body || {};
  const saved = [];
  for (const f of SETTING_FIELDS) {
    if (!(f.key in b)) continue;
    const v = String(b[f.key] ?? '').trim();
    if (f.secret && v.startsWith(MASK)) continue;     // 마스킹된 값 그대로 = 변경 없음
    if (v === '') deleteSetting(f.key); else setSetting(f.key, v);
    saved.push(f.key);
  }
  res.json({ ok: true, saved });
});

router.post('/settings/test-naver', wrap(async (req, res) => {
  const items = await collectors.naverShopping(req.body.keyword || '화장품', 100);
  res.json({ ok: true, found: items.length, sample: items.slice(0, 5).map(i => ({ name: i.name, website: i.website })) });
}));

router.post(['/settings/test-inbox', '/settings/test-pop3'], wrap(async (req, res) => {
  const st = await inbox.verifyInbox();
  res.json({ ok: true, ...st });
}));

router.post('/settings/test-sheet', wrap(async (req, res) => {
  const which = req.body.which === 'advertisers' ? 'ADVERTISER_SHEET_CSV' : 'BLOCKED_SHEET_CSV';
  const rows = await fetchSheetCsv(req.body.url || getConfig(which));
  res.json({ ok: true, rows: rows.length, header: rows[0] || [] });
}));

// ---------- 회신 → 구글 시트(인입광고주 리스트) ----------
const replySheet = require('../services/reply-sheet');
router.post('/settings/test-reply-sheet', wrap(async (req, res) => res.json({ ok: true, ...(await replySheet.testConnection()) })));
router.get('/reply-sheet', (req, res) => res.json({ status: replySheet.status(), recent: replySheet.recent(Number(req.query.limit) || 30) }));
// 대기 건 지금 보내기 (retryFailed: 실패로 표시된 건도 다시 시도)
router.post('/reply-sheet/flush', wrap(async (req, res) => res.json(await replySheet.flushQueue({ retryFailed: !!(req.body && req.body.retryFailed) }))));
// 본문 추출 미리보기 (양식 점검용): { text, subject, fromName, fromEmail }
router.post('/reply-sheet/preview', (req, res) => {
  const b = req.body || {};
  res.json(replySheet.extractFields({ text: String(b.text || ''), subject: String(b.subject || ''), fromName: String(b.fromName || ''), fromEmail: String(b.fromEmail || ''), received: '' }));
});
router.delete('/reply-sheet/:id', (req, res) => { db.prepare('DELETE FROM sheet_queue WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

// ---------- 수신함 (POP3) ----------
router.get('/inbox', (req, res) => {
  const { kind = '', q = '', page = 1, size = 50 } = req.query;
  const where = [], params = [];
  if (kind) { where.push('kind = ?'); params.push(kind); }
  if (q) { where.push('(from_email LIKE ? OR from_name LIKE ? OR subject LIKE ? OR company_name LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM inbox ${w}`).get(...params).n;
  const limit = Math.min(200, Number(size) || 50);
  const rows = db.prepare(`SELECT * FROM inbox ${w} ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, (Math.max(1, Number(page)) - 1) * limit);
  const counts = db.prepare("SELECT kind, COUNT(*) AS n FROM inbox GROUP BY kind").all().reduce((o, r) => { o[r.kind] = r.n; return o; }, {});
  res.json({ total, rows, counts, status: inbox.inboxStatus() });
});
router.post('/inbox/fetch', wrap(async (req, res) => {
  res.json(await inbox.fetchInbox());
}));
router.delete('/inbox/:id', (req, res) => { db.prepare('DELETE FROM inbox WHERE id = ?').run(req.params.id); res.json({ ok: true }); });

// ---------- 데이터 보관 (자동 저장 상태 / 지금 저장) ----------
router.get('/storage', (req, res) => res.json(require('../services/persist').status()));
router.post('/storage/save', wrap(async (req, res) => {
  const s = await require('../services/persist').flush({ always: true });
  if (!s.enabled) return res.status(400).json({ error: s.error || '데이터 보관이 설정되지 않았습니다.' });
  if (s.error) return res.status(502).json({ error: s.error });
  res.json(s);
}));

// ---------- 백업 / 복원 ----------
// 표를 하나씩 읽어 바로 내려보낸다. 표와 표 사이에 잠깐 양보해, 큰 백업(수만 행)을 만드는 동안에도
// 다른 요청(Render 헬스 체크 포함, 5초 제한)이 막히지 않게 한다.
router.get('/backup', wrap(async (req, res) => {
  const tables = ['companies', 'blocked', 'advertisers', 'documents', 'campaigns', 'sends', 'inquiries', 'collect_jobs', 'week_plan', 'mail_templates', 'inbox'];
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="weplatform_backup_${new Date().toISOString().slice(0, 10)}.json"`);
  res.write(`{"exported_at":${JSON.stringify(new Date().toISOString())},"tables":{`);
  for (let i = 0; i < tables.length; i++) {
    const rows = db.prepare(`SELECT * FROM ${tables[i]}`).all();
    res.write(`${i ? ',' : ''}${JSON.stringify(tables[i])}:${JSON.stringify(rows)}`);
    await new Promise((r) => setImmediate(r));
  }
  res.end('}}');
}));
router.post('/restore', memUpload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '백업 파일을 첨부해 주세요.' });
  const data = JSON.parse(req.file.buffer.toString('utf8'));
  const tables = ['companies', 'blocked', 'advertisers', 'documents', 'campaigns', 'sends', 'inquiries', 'collect_jobs', 'week_plan', 'mail_templates', 'inbox'];
  let restored = 0;
  // 복원 중에는 외래키 연쇄 삭제를 끈다: 같은 id의 캠페인을 덮어쓸 때(INSERT OR REPLACE) 그 캠페인의 발송내역이 지워지지 않게 한다
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('BEGIN').run();
  try {
    for (const t of tables) {
      const rows = (data.tables && data.tables[t]) || [];
      if (!rows.length) continue;
      // 예전 사이트(weplatform-sales) 백업에는 없는 컬럼이 있을 수 있으므로, 이 DB에 있는 컬럼만 넣는다
      const have = new Set(db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
      const cols = Object.keys(rows[0]).filter((c) => have.has(c));
      if (!cols.length) continue;
      const stmt = db.prepare(`INSERT OR REPLACE INTO ${t}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
      for (const r of rows) { stmt.run(...cols.map(c => r[c])); restored++; }
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); return res.status(400).json({ error: '복원 실패: ' + e.message }); }
  finally { db.exec('PRAGMA foreign_keys = ON'); }
  res.json({ restored });
});

module.exports = router;
