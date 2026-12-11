// 회신 → 구글 스프레드시트("인입광고주 리스트") 자동 정리
//  - 받은편지함에서 회신(또는 문의)이 감지되면 본문에서 기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용을 추출해
//    대기열(sheet_queue)에 넣고, 스프레드시트에 붙인 Apps Script 웹앱(scripts/reply-sheet.gs)으로 POST 한다.
//  - 전송 실패(네트워크 · 웹앱 미배포 등)는 대기열에 남아 다음 수신 확인 때 자동으로 다시 보낸다.
//  - 설정: REPLY_SHEET_WEBAPP_URL(웹앱 주소) · REPLY_SHEET_TOKEN(비밀 토큰) · REPLY_SHEET_KINDS(reply,inquiry) · REPLY_SHEET_URL(시트 링크, 표시용)
const { db, getConfig, getSetting, setSetting, normalizeEmail, normalizeDomain } = require('../db');

db.exec(`
CREATE TABLE IF NOT EXISTS sheet_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uidl TEXT UNIQUE,                 -- 수신 메일 식별자 (inbox.uidl) : 같은 메일을 두 번 보내지 않게
  kind TEXT DEFAULT 'reply',        -- reply | inquiry
  payload TEXT NOT NULL,            -- JSON {기업명, 성함, 연락처, 홈페이지, 월예산, 문의내용, 이메일, 수신일시, 제목}
  status TEXT DEFAULT 'queued',     -- queued | sent | failed
  attempts INTEGER DEFAULT 0,
  error TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sheet_queue_status ON sheet_queue(status);
`);

const DEFAULT_SHEET_URL = 'https://docs.google.com/spreadsheets/d/1JNVXrgs1R47ToWo0czofYJh2XONHjfyeH0e4mx8PVUo';
const MAX_ATTEMPTS = 30;            // 5분 간격 수신 확인 기준 약 2시간 반 동안 재시도 뒤 '실패'로 표시 (화면에서 다시 시도 가능)
const BATCH = 20;

function config() {
  const kinds = String(getConfig('REPLY_SHEET_KINDS') || 'reply').toLowerCase().split(/[,\s]+/).filter(Boolean);
  return {
    webappUrl: String(getConfig('REPLY_SHEET_WEBAPP_URL') || '').trim(),
    token: String(getConfig('REPLY_SHEET_TOKEN') || '').trim(),
    kinds: new Set(kinds.length ? kinds : ['reply']),
    sheetUrl: String(getConfig('REPLY_SHEET_URL') || DEFAULT_SHEET_URL).trim(),
    configured: !!String(getConfig('REPLY_SHEET_WEBAPP_URL') || '').trim(),
  };
}

// ---------------------------------------------------------------------------
// 본문에서 항목 추출
// ---------------------------------------------------------------------------
const OWN_DOMAINS = ['weplatform.kr', 'weplatform.net', 'weplatform.co.kr'];
const FREE_MAIL = ['naver.com', 'gmail.com', 'daum.net', 'hanmail.net', 'nate.com', 'kakao.com', 'hotmail.com', 'outlook.com', 'yahoo.com', 'icloud.com', 'me.com', 'live.com', 'msn.com'];
const QUOTE_RE = /^\s*(>|-{2,}\s*$|_{3,}\s*$|On .+wrote:|.*(님이 )?작성(했습니다)?:|.*Original Message|.*원본 메시지|보낸 사람:|From:|Sent from my|Outlook|-----Original)/i;

// 회신 본문 중 인용(우리가 보낸 원문) 앞부분만 남긴다
function replyBody(text, max = 2000) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const raw of lines) {
    const line = raw.replace(/ /g, ' ');
    if (/^\s*>/.test(line)) break;
    if (/^\s*-{2,}\s*$|^\s*_{3,}\s*$/.test(line)) break;
    if (/(wrote:|작성:|작성했습니다:|Original Message|원본 메시지|보낸 사람:|^\s*From:|^\s*Sent:|^\s*-----Original)/i.test(line)) break;
    if (/^On .+(wrote|écrit)/i.test(line)) break;
    out.push(line.trimEnd());
  }
  // 앞뒤 빈 줄 · 연속 빈 줄 정리
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}

// "라벨: 값" 형태 한 줄 찾기 (성함: 홍길동 / 회사명 - ○○ / 예산 : 500만원)
function labeled(body, labels) {
  const re = new RegExp(`(?:^|\\n)\\s*[\\[\\(•·\\-*■□▶▪]*\\s*(?:${labels.join('|')})\\s*[:：\\-–]\\s*([^\\n]{1,80})`, 'i');
  const m = body.match(re);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

const MOBILE_RE = /(?:\+?82[-.\s]?)?0?1[016789][-.\s)]?\d{3,4}[-.\s]?\d{4}\b/g;
const LANDLINE_RE = /(?:\+?82[-.\s]?)?0(?:2|[3-6][1-5]|70|50\d?)[-.\s)]?\d{3,4}[-.\s]?\d{4}\b/g;
function normalizePhone(p) {
  let d = String(p || '').replace(/[^\d]/g, '');
  if (d.startsWith('82')) d = '0' + d.slice(2);
  if (d.length === 11) return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  if (d.length === 10) return d.startsWith('02') ? `${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}` : `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 9 && d.startsWith('02')) return `${d.slice(0, 2)}-${d.slice(2, 5)}-${d.slice(5)}`;
  return String(p || '').trim();
}
function findPhone(body) {
  const lab = labeled(body, ['연락처', '휴대폰', '휴대전화', '핸드폰', '전화번호', '전화', 'Tel', 'Mobile', 'Phone', 'H\\.?P', 'M', 'T']);
  const pick = (src) => {
    const mob = src.match(MOBILE_RE);
    if (mob && mob.length) return normalizePhone(mob[0]);
    const land = src.match(LANDLINE_RE);
    if (land && land.length) return normalizePhone(land[0]);
    return '';
  };
  return pick(lab) || pick(body);
}

function findWebsite(body, exclude = []) {
  const skip = new Set([...OWN_DOMAINS, ...exclude.map(normalizeDomain)].filter(Boolean));
  const skipRe = /(google\.com|docs\.google|facebook\.com|instagram\.com|youtube\.com|naver\.com\/?$|kakao\.com|linkedin\.com|smartstore\.naver\.com\/?$|blog\.naver\.com\/?$)/i;
  const lab = labeled(body, ['홈페이지', '웹사이트', '사이트', '쇼핑몰', 'Web', 'Website', 'URL', 'Homepage']);
  const cands = [];
  for (const src of [lab, body]) {
    const m = src.match(/https?:\/\/[^\s<>"')\]]+|(?:^|[\s(（<\[])www\.[a-z0-9.\-]+\.[a-z]{2,}(?:\/[^\s<>"')\]]*)?|(?:^|[\s(（<\[])[a-z0-9\-]+(?:\.[a-z0-9\-]+)*\.(?:co\.kr|com|kr|net|shop|store|io|me|biz|org)(?:\/[^\s<>"')\]]*)?(?=[\s)）>\].,]|$)/gim) || [];
    for (let u of m) {
      u = u.trim().replace(/^[\s(（<\[]+/, '').replace(/[.,;:]+$/, '');
      const d = normalizeDomain(u);
      if (!d || !d.includes('.') || skip.has(d) || skipRe.test(u)) continue;
      if (/@/.test(u)) continue;                        // 이메일 주소의 도메인 부분은 제외
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u.replace(/^\/+/, '');
      cands.push(u);
    }
    if (cands.length) break;
  }
  return cands[0] || '';
}

// 금액 구절: "500만원" "300~500만 원" "1,000만원 내외" "2천만원 정도" "월 300만원 선" (뒤따르는 문장은 잘라낸다)
const AMOUNT = '[\\d,.]+(?:\\s*(?:억|천만|백만|만)\\s*원?)?\\s*(?:(?:~|-|–|에서)\\s*[\\d,.]+)?\\s*(?:억|천만|백만|만)\\s*원?(?:\\s*(?:정도|내외|선|이하|이상|미만|대|가량|예상|이내|부터|~))?';
const BUDGET_AFTER_KEYWORD = new RegExp(`(?:예산|광고비|집행|비용)[^\\n]{0,20}?((?:(?:월|매달|매월)\\s*)?${AMOUNT})`);
const BUDGET_MONTHLY = new RegExp(`((?:월|매달|매월)\\s*${AMOUNT})`);
function findBudget(body) {
  const lab = labeled(body, ['월\\s*예산', '광고\\s*예산', '예산', '월\\s*광고비', '광고비', '집행\\s*예산', 'Budget']);
  if (lab) return lab.slice(0, 40);
  // "예산은 월 500만원 정도 생각합니다" · "매달 1,000만원 집행 중" 같은 문장에서 금액 구절만
  const m = body.match(BUDGET_AFTER_KEYWORD) || body.match(BUDGET_MONTHLY);
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 40) : '';
}

function cleanName(s) {
  return String(s || '').replace(/["'<>]/g, '').replace(/\s*(님|씀|드림|올림|배상)\s*$/, '').replace(/\s*[(\[（].*?[)\]）]\s*/g, ' ').trim();
}

// 시트 한 행 만들기
//  info: { text, subject, fromName, fromEmail, received, send (sends 행 또는 null), company (companies 행 또는 null) }
function extractFields(info) {
  const body = replyBody(info.text);
  const send = info.send || {}, co = info.company || {};
  const fromEmail = normalizeEmail(info.fromEmail);
  const fromDomain = fromEmail.split('@')[1] || '';

  const companyName = send.company_name || co.name || labeled(body, ['기업명', '회사명', '업체명', '브랜드명', '브랜드', '상호', '회사', '업체', 'Company'])
    || (fromDomain && !FREE_MAIL.includes(fromDomain) ? fromDomain.replace(/^www\./, '').split('.')[0] : '') || cleanName(info.fromName);
  const person = labeled(body, ['성함', '이름', '담당자명', '담당자', '담당', '성명', 'Name']) || send.contact_name || co.contact_name || cleanName(info.fromName);
  const phone = findPhone(body) || co.phone || fromEmail;
  const website = findWebsite(body, [fromEmail, info.fromName]) || co.website
    || (fromDomain && !FREE_MAIL.includes(fromDomain) && !OWN_DOMAINS.includes(fromDomain) ? 'https://' + fromDomain : '');
  const budget = findBudget(body);
  const message = body || String(info.subject || '').trim();

  return {
    기업명: String(companyName || '').trim().slice(0, 100),
    성함: String(person || '').trim().slice(0, 50),
    연락처: String(phone || '').trim().slice(0, 60),
    홈페이지: String(website || '').trim().slice(0, 200),
    월예산: String(budget || '').trim().slice(0, 60),
    문의내용: message.slice(0, 2000),
    이메일: fromEmail,
    제목: String(info.subject || '').slice(0, 200),
    수신일시: info.received || '',
    업종: send.industry || co.industry || '',
  };
}

// ---------------------------------------------------------------------------
// 대기열
// ---------------------------------------------------------------------------
// 수신 처리(inbox.processMessage)에서 호출: 회신 · 문의 한 건을 대기열에 넣는다
function queueReply({ uidl, kind, text, subject, fromName, fromEmail, received, send }) {
  const cfg = config();
  if (!cfg.kinds.has(kind)) return null;
  let company = null;
  try {
    if (send && send.company_id) company = db.prepare('SELECT * FROM companies WHERE id = ?').get(send.company_id) || null;
    if (!company && fromEmail) company = db.prepare('SELECT * FROM companies WHERE lower(email) = ? ORDER BY id DESC LIMIT 1').get(normalizeEmail(fromEmail)) || null;
  } catch { /* noop */ }
  const row = extractFields({ text, subject, fromName, fromEmail, received, send, company });
  const r = db.prepare('INSERT OR IGNORE INTO sheet_queue(uidl, kind, payload) VALUES (?, ?, ?)').run(uidl, kind, JSON.stringify(row));
  return r.changes ? row : null;
}

function toLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function postRows(cfg, rows) {
  const res = await fetch(cfg.webappUrl, {
    method: 'POST',
    redirect: 'follow',                                   // Apps Script 웹앱은 302로 결과 페이지에 넘긴다
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },   // CORS 사전 요청 없이 doPost 가 받도록 text/plain
    body: JSON.stringify({ token: cfg.token, rows }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* HTML 응답 */ }
  if (!res.ok) throw new Error(`웹앱 응답 ${res.status}${data && data.error ? ': ' + data.error : ''}`);
  if (!data) {
    if (/Google Apps Script|accounts\.google\.com|로그인|Sign in/i.test(text)) throw new Error('웹앱이 로그인 페이지를 돌려줬습니다. 배포 시 "액세스 권한: 모든 사용자"로 설정했는지 확인해 주세요.');
    throw new Error('웹앱 응답을 해석할 수 없습니다: ' + text.replace(/\s+/g, ' ').slice(0, 120));
  }
  if (data.ok === false || data.error) throw new Error(data.error || '웹앱이 오류를 돌려줬습니다.');
  return data;
}

let flushing = false;
// 대기 중인 행을 웹앱으로 보낸다 (수신 확인 뒤 · 화면의 "다시 시도" 에서 호출)
async function flushQueue({ retryFailed = false } = {}) {
  const cfg = config();
  const result = { sent: 0, failed: 0, pending: 0, skipped: false, message: '' };
  if (!cfg.configured) { result.skipped = true; result.message = '웹앱 주소가 설정되지 않았습니다.'; return result; }
  if (flushing) { result.skipped = true; result.message = '이미 전송 중입니다.'; return result; }
  flushing = true;
  try {
    if (retryFailed) db.prepare("UPDATE sheet_queue SET status = 'queued', attempts = 0 WHERE status = 'failed'").run();
    for (;;) {
      const rows = db.prepare("SELECT * FROM sheet_queue WHERE status = 'queued' ORDER BY id LIMIT ?").all(BATCH);
      if (!rows.length) break;
      const ids = rows.map((r) => r.id);
      try {
        const data = await postRows(cfg, rows.map((r) => ({ id: r.id, kind: r.kind, ...JSON.parse(r.payload) })));
        const now = toLocal();
        db.prepare(`UPDATE sheet_queue SET status = 'sent', sent_at = ?, error = '', attempts = attempts + 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(now, ...ids);
        result.sent += rows.length;
        require('./persist').quiet(() => setSetting('REPLY_SHEET_LAST_RESULT', `정상 · ${now} ${rows.length}건 추가${data.appended != null ? ` (시트 ${data.appended}행)` : ''}`));
      } catch (e) {
        const msg = String(e.message || e).slice(0, 300);
        db.prepare(`UPDATE sheet_queue SET attempts = attempts + 1, error = ?, status = CASE WHEN attempts + 1 >= ? THEN 'failed' ELSE 'queued' END WHERE id IN (${ids.map(() => '?').join(',')})`).run(msg, MAX_ATTEMPTS, ...ids);
        result.failed += rows.length;
        result.message = msg;
        require('./persist').quiet(() => setSetting('REPLY_SHEET_LAST_RESULT', `실패 · ${toLocal()} ${msg}`));
        break;                                            // 같은 원인으로 계속 실패할 것이므로 이번에는 멈춘다
      }
    }
    result.pending = db.prepare("SELECT COUNT(*) AS n FROM sheet_queue WHERE status = 'queued'").get().n;
    return result;
  } finally {
    flushing = false;
  }
}

// 관리 › API 관리의 "시트 연결 테스트": 웹앱에 ping 을 보내 토큰 · 시트 접근을 확인한다
async function testConnection() {
  const cfg = config();
  if (!cfg.configured) throw new Error('웹앱 주소(REPLY_SHEET_WEBAPP_URL)를 먼저 저장해 주세요.');
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(cfg.webappUrl)) throw new Error('웹앱 주소는 https://script.google.com/macros/s/…/exec 형태여야 합니다.');
  const res = await fetch(cfg.webappUrl, {
    method: 'POST', redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token: cfg.token, ping: true }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* noop */ }
  if (!data) {
    if (/accounts\.google\.com|Sign in|로그인/i.test(text)) throw new Error('웹앱이 로그인 페이지를 돌려줬습니다. Apps Script 배포에서 "액세스 권한: 모든 사용자"로 설정해 주세요.');
    throw new Error(`웹앱 응답 ${res.status}: ` + text.replace(/\s+/g, ' ').slice(0, 120));
  }
  if (data.ok === false || data.error) throw new Error(data.error || '웹앱 오류');
  return data;        // { ok, sheet, header, rows, version }
}

function status() {
  const cfg = config();
  const c = db.prepare("SELECT status, COUNT(*) AS n FROM sheet_queue GROUP BY status").all().reduce((o, r) => { o[r.status] = r.n; return o; }, {});
  const lastErr = db.prepare("SELECT error FROM sheet_queue WHERE error != '' ORDER BY id DESC LIMIT 1").get();
  return {
    configured: cfg.configured, hasToken: !!cfg.token, kinds: Array.from(cfg.kinds), sheetUrl: cfg.sheetUrl,
    queued: c.queued || 0, sent: c.sent || 0, failed: c.failed || 0,
    lastResult: getSetting('REPLY_SHEET_LAST_RESULT', ''), lastError: lastErr ? lastErr.error : '',
  };
}

function recent(limit = 30) {
  return db.prepare('SELECT id, uidl, kind, payload, status, attempts, error, created_at, sent_at FROM sheet_queue ORDER BY id DESC LIMIT ?').all(limit)
    .map((r) => { let p = {}; try { p = JSON.parse(r.payload); } catch { /* noop */ } return { ...r, payload: p }; });
}

// 수신 확인 뒤에 호출: 대기열을 백그라운드로 비운다 (수신 처리 흐름을 막지 않음)
function flushSoon() {
  const cfg = config();
  if (!cfg.configured) return;
  if (!db.prepare("SELECT 1 FROM sheet_queue WHERE status = 'queued' LIMIT 1").get()) return;
  const t = setTimeout(() => { flushQueue().catch((e) => console.error('[reply-sheet]', String(e.message).slice(0, 160))); }, 500);
  if (t.unref) t.unref();
}

module.exports = { config, extractFields, replyBody, queueReply, flushQueue, flushSoon, testConnection, status, recent, DEFAULT_SHEET_URL };
