// SQLite (node:sqlite 내장) 기반 데이터 계층
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const { DATA_DIR, UPLOAD_DIR, DB_FILE } = require('./paths');

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  website TEXT DEFAULT '',
  domain TEXT DEFAULT '',
  industry TEXT DEFAULT '',
  category_mid TEXT DEFAULT '',
  category_sub TEXT DEFAULT '',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  note TEXT DEFAULT '',
  platform TEXT DEFAULT '',
  source TEXT DEFAULT 'manual',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_companies_industry ON companies(industry);
CREATE INDEX IF NOT EXISTS idx_companies_email ON companies(email);
CREATE INDEX IF NOT EXISTS idx_companies_name ON companies(name);

CREATE TABLE IF NOT EXISTS blocked (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  website TEXT DEFAULT '',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  reason TEXT DEFAULT '',
  registered_at TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_blocked_name ON blocked(name);

CREATE TABLE IF NOT EXISTS advertisers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  website TEXT DEFAULT '',
  email TEXT DEFAULT '',
  industry TEXT DEFAULT '',
  note TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,              -- reference | newsletter
  industry TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT DEFAULT '',
  filename TEXT NOT NULL,          -- 원본 파일명
  stored TEXT NOT NULL,            -- 저장 파일명
  mime TEXT DEFAULT '',
  size INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,              -- reference | newsletter
  industry TEXT DEFAULT '',
  document_id INTEGER,
  document_title TEXT DEFAULT '',
  sender_name TEXT DEFAULT '',
  sender_email TEXT DEFAULT '',
  subject TEXT NOT NULL,
  body TEXT DEFAULT '',
  total INTEGER DEFAULT 0,
  sent INTEGER DEFAULT 0,
  failed INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  status TEXT DEFAULT 'queued',    -- queued | sending | done | error
  error TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS sends (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  company_id INTEGER,
  company_name TEXT DEFAULT '',
  email TEXT NOT NULL,
  industry TEXT DEFAULT '',
  status TEXT DEFAULT 'queued',    -- queued | sent | failed | skipped
  error TEXT DEFAULT '',
  reply_status TEXT DEFAULT '미응답', -- 미응답 | 회신 | 거절 | 관심 | 미팅
  reply_memo TEXT DEFAULT '',
  replied_at TEXT,
  sent_at TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_sends_campaign ON sends(campaign_id);
CREATE INDEX IF NOT EXISTS idx_sends_email ON sends(email);

CREATE TABLE IF NOT EXISTS inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT DEFAULT '문의',         -- 문의 | 진단신청 | 회신
  company TEXT DEFAULT '',
  name TEXT DEFAULT '',
  email TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  industry TEXT DEFAULT '',
  message TEXT DEFAULT '',
  source TEXT DEFAULT 'manual',    -- manual | web | mail
  status TEXT DEFAULT '신규',       -- 신규 | 처리중 | 완료
  assignee TEXT DEFAULT '',
  memo TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS collect_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT DEFAULT '',
  industry TEXT DEFAULT '',
  category_mid TEXT DEFAULT '',
  category_sub TEXT DEFAULT '',
  keyword TEXT DEFAULT '',
  status TEXT DEFAULT 'queued',    -- queued | running | done | error
  found INTEGER DEFAULT 0,
  added INTEGER DEFAULT 0,
  message TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`);

// ---------- 스키마 보강 (기존 DB · 예전 사이트 백업을 복원한 DB에도 안전하게 적용) ----------
function addColumn(table, col, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('companies', 'contact_name', "TEXT DEFAULT ''");
addColumn('sends', 'contact_name', "TEXT DEFAULT ''");
addColumn('sends', 'message_id', "TEXT DEFAULT ''");           // 발송한 메일의 Message-ID (회신의 In-Reply-To와 맞춰 보는 용도)
addColumn('sends', 'provider', "TEXT DEFAULT ''");             // brevo | resend | gmail | hiworks
addColumn('sends', 'provider_id', "TEXT DEFAULT ''");          // 발송사가 돌려준 메시지 ID (웹훅 매칭용)
addColumn('sends', 'accepted', 'INTEGER DEFAULT 0');           // 발송사가 접수한 건(일일 한도 집계용)
addColumn('sends', 'scheduled_at', 'TEXT');                    // 한도 초과로 예약된 발송 시각
addColumn('sends', 'delivered_at', 'TEXT');                    // 웹훅: 전달 완료
addColumn('sends', 'opened_at', 'TEXT');                       // 자료 링크 첫 열람
addColumn('sends', 'doc_opens', 'INTEGER DEFAULT 0');          // 자료 링크 열람 횟수
addColumn('campaigns', 'attach_file', 'INTEGER DEFAULT 0');     // 1이면 자료를 링크 대신 파일로 첨부해 보낸다
addColumn('sends', 'unsubscribed_at', 'TEXT');                 // 수신거부 링크 클릭
addColumn('campaigns', 'ad_mark', 'INTEGER DEFAULT 0');        // 제목에 (광고) 표기
addColumn('campaigns', 'scheduled_at', 'TEXT');                // 남은 예약 건의 발송 시각
db.exec('CREATE INDEX IF NOT EXISTS idx_sends_message_id ON sends(message_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_sends_provider_id ON sends(provider_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_sends_status ON sends(status)');

// ---------- 공통 유틸 ----------
function normalizeDomain(url) {
  if (!url) return '';
  let u = String(url).trim().toLowerCase();
  u = u.replace(/^https?:\/\//, '').replace(/^www\./, '');
  u = u.split(/[\/\s?#]/)[0];
  return u;
}

function normalizeEmail(e) {
  return String(e || '').trim().toLowerCase();
}

function splitEmails(text) {
  if (!text) return [];
  const found = String(text).match(/[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi) || [];
  return Array.from(new Set(found.map(normalizeEmail)));
}

function getSetting(key, def = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : def;
}
// 설정값: DB(settings) 우선, 없으면 환경변수
function getConfig(key, envKey = key) {
  const v = getSetting(key);
  if (v !== null && v !== undefined && String(v) !== '') return String(v);
  return process.env[envKey] || '';
}
function deleteSetting(key) { db.prepare('DELETE FROM settings WHERE key = ?').run(key); }
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// 영업금지 매칭 세트 (이름 / 도메인 / 이메일)
function blockedSets() {
  const rows = db.prepare('SELECT name, website, email FROM blocked').all();
  const names = new Set();
  const domains = new Set();
  const emails = new Set();
  for (const r of rows) {
    if (r.name) names.add(r.name.replace(/\s+/g, '').toLowerCase());
    for (const w of String(r.website || '').split(/\s+/)) {
      const d = normalizeDomain(w);
      if (d && d.includes('.')) domains.add(d);
    }
    for (const e of splitEmails(r.email)) emails.add(e);
  }
  return { names, domains, emails };
}

function isBlocked(sets, { name, website, email }) {
  const n = (name || '').replace(/\s+/g, '').toLowerCase();
  if (n && sets.names.has(n)) return '업체명 일치';
  const e = normalizeEmail(email);
  if (e && sets.emails.has(e)) return '이메일 일치';
  const d = normalizeDomain(website);
  if (d && sets.domains.has(d)) return '도메인 일치';
  if (e) {
    const ed = e.split('@')[1];
    const freeMail = ['naver.com', 'gmail.com', 'daum.net', 'hanmail.net', 'nate.com', 'kakao.com', 'hotmail.com', 'outlook.com', 'yahoo.com'];
    if (ed && !freeMail.includes(ed) && sets.domains.has(ed)) return '이메일 도메인 일치';
  }
  return null;
}

// 이미 저장된 업종 이름도 맞춘다 (서버 시작 때 한 번). 바꾼 행 수를 돌려준다
function normalizeIndustries() {
  const { canonicalIndustry } = require('./categories');
  let changed = 0;
  for (const table of ['companies', 'advertisers', 'documents', 'sends', 'campaigns', 'collect_jobs']) {
    let values;
    try { values = db.prepare(`SELECT DISTINCT industry FROM ${table} WHERE industry IS NOT NULL AND industry <> ''`).all().map((r) => r.industry); }
    catch { continue; }                                   // 그 표에 업종 칸이 없으면 넘어간다
    for (const v of values) {
      const c = canonicalIndustry(v);
      if (c && c !== v) changed += Number(db.prepare(`UPDATE ${table} SET industry = ? WHERE industry = ?`).run(c, v).changes);
    }
  }
  return changed;
}

// 웹사이트에 gift가 들어간 업체를 B2B 업종으로 (서버 시작 때). 바꾼 업체 수를 돌려준다
function applyWebsiteIndustryRules() {
  return Number(db.prepare("UPDATE companies SET industry = 'B2B' WHERE lower(website) LIKE '%gift%' AND industry <> 'B2B'").run().changes);
}

// 업체 중복 판단 열쇠: 업체명(띄어쓰기 무시) · 웹사이트 주소(프로토콜·www·끝 '/' 무시, 경로 포함) · 이메일(추가 이메일 포함)
// 스마트스토어처럼 여러 업체가 쓰는 도메인이 있어 도메인만으로는 같은 업체로 보지 않는다
const normalizeName = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
function normalizeUrl(url) {
  return String(url || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}
const EXTRA_EMAIL_RE = /추가 이메일:\s*([^/]*)/;
const EXTRA_SITE_RE = /추가 웹사이트:\s*(\S+(?:,\s*\S+)*)/;
function companyEmailList(c) {
  const extra = EXTRA_EMAIL_RE.exec(c.note || '');
  return Array.from(new Set([...splitEmails(c.email), ...(extra ? splitEmails(extra[1]) : [])]));
}
function companyKeys(c) {
  const keys = [];
  const n = normalizeName(c.name); if (n) keys.push('n:' + n);
  const u = normalizeUrl(c.website); if (u) keys.push('u:' + u);
  for (const e of companyEmailList(c)) keys.push('e:' + e);
  return keys;
}
// 이미 등록된 업체의 열쇠 모음 (가져오기·수집에서 중복 건너뛰기용)
function companyKeySet() {
  const set = new Set();
  for (const c of db.prepare('SELECT name, website, email, note FROM companies').all()) for (const k of companyKeys(c)) set.add(k);
  return set;
}

// 중복 업체 합치기: 업체명·웹사이트 주소·이메일 중 하나라도 같으면 한 업체로 본다.
// 남기는 업체 = 이메일이 있는 것 → 자체 홈페이지(스마트스토어·블로그 등 아닌 것) → 먼저 등록된 것 순.
// 지우는 업체의 이메일·웹사이트·빈 칸 정보는 남기는 업체로 옮기고, 발송 기록도 남기는 업체로 잇는다.
const SHARED_SITE_RE = /(^|\.)(naver\.com|instagram\.com|facebook\.com|youtube\.com|kakao\.com|11st\.co\.kr|coupang\.com|gmarket\.co\.kr|auction\.co\.kr)$/;
function dedupeCompanies() {
  const rows = db.prepare('SELECT * FROM companies ORDER BY id').all();
  const parent = new Map(rows.map((c) => [c.id, c.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const owner = new Map();
  for (const c of rows) for (const k of companyKeys(c)) {
    if (!owner.has(k)) owner.set(k, c.id);
    else { const a = find(owner.get(k)), b = find(c.id); if (a !== b) parent.set(Math.max(a, b), Math.min(a, b)); }
  }
  const groups = new Map();
  for (const c of rows) { const r = find(c.id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(c); }
  const score = (c) => (companyEmailList(c).length ? 2 : 0) + (c.website && !SHARED_SITE_RE.test(normalizeDomain(c.website)) ? 1 : 0);
  const stripExtras = (note) => String(note || '').split(' / ').map((p) => p.trim())
    .filter((p) => p && !p.startsWith('추가 이메일:') && !p.startsWith('추가 웹사이트:'));
  const upd = db.prepare(`UPDATE companies SET website=?, domain=?, industry=?, category_mid=?, category_sub=?, email=?, phone=?, note=?, platform=?, contact_name=? WHERE id=?`);
  const moveSends = db.prepare('UPDATE sends SET company_id = ? WHERE company_id = ?');
  const del = db.prepare('DELETE FROM companies WHERE id = ?');
  let merged = 0, removed = 0;
  const examples = [];
  db.prepare('BEGIN').run();
  try {
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const keep = list.slice().sort((a, b) => score(b) - score(a) || a.id - b.id)[0];
      const others = list.filter((c) => c.id !== keep.id);
      const all = [keep, ...others];
      const pick = (f) => (all.find((c) => String(c[f] || '').trim()) || keep)[f] || '';
      const website = keep.website || pick('website');
      const emails = Array.from(new Set(all.flatMap(companyEmailList)));
      const siteSeen = new Set([normalizeUrl(website)]);
      const sites = [];
      for (const c of all) {
        const extra = EXTRA_SITE_RE.exec(c.note || '');
        for (const s of [c.website, ...(extra ? extra[1].split(/,\s*/) : [])]) {
          const u = normalizeUrl(s); if (u && !siteSeen.has(u)) { siteSeen.add(u); sites.push(String(s).trim()); }
        }
      }
      const notes = Array.from(new Set(all.flatMap((c) => stripExtras(c.note))));
      if (emails.length > 1) notes.push('추가 이메일: ' + emails.slice(1).join(', '));
      if (sites.length) notes.push('추가 웹사이트: ' + sites.join(', '));
      upd.run(website, normalizeDomain(website), keep.industry || pick('industry'), keep.category_mid || pick('category_mid'), keep.category_sub || pick('category_sub'),
        emails[0] || '', keep.phone || pick('phone'), notes.join(' / '), keep.platform || pick('platform'), keep.contact_name || pick('contact_name'), keep.id);
      for (const c of others) { moveSends.run(keep.id, c.id); del.run(c.id); }
      merged++; removed += others.length;
      if (examples.length < 30) examples.push(`${keep.name}(#${keep.id}) ← ${others.map((c) => '#' + c.id).join(', ')}`);
    }
    db.prepare('COMMIT').run();
  } catch (e) { db.prepare('ROLLBACK').run(); throw e; }
  return { merged, removed, examples };
}

module.exports = { applyWebsiteIndustryRules, dedupeCompanies, companyKeys, companyKeySet, normalizeIndustries, db, DATA_DIR, UPLOAD_DIR, addColumn, normalizeDomain, normalizeEmail, splitEmails, getSetting, setSetting, getConfig, deleteSetting, blockedSets, isBlocked };
