// SQLite (node:sqlite 내장) 기반 데이터 계층
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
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

module.exports = { db, DATA_DIR, UPLOAD_DIR, normalizeDomain, normalizeEmail, splitEmails, getSetting, setSetting, getConfig, deleteSetting, blockedSets, isBlocked };
