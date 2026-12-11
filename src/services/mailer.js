// 메일 발송
//   기본(api)  : Brevo API(주, 300통/일) → Resend API(보조, 100통/일) 순서로 배정하고, 한도를 넘는 건은 다음 발송 시각으로 예약한다.
//                HTTPS 호출이므로 Render 무료 플랜에서도 중계 서버 없이 바로 나간다. 첨부는 붙이지 않고 다운로드 링크를 넣는다.
//   보조(gmail) : Gmail SMTP(앱 비밀번호). 보낸 사람이 Gmail 주소로 바뀌므로 비상용. Render에서는 중계 Worker 필요.
//   하이웍스(hiworks): 회사 메일(contact@weplatform.kr) SMTP. 하이웍스는 해외 IP를 막아 서울 리전 중계 Worker로 보낸다.
//                하루 상한 SMTP_DAILY_LIMIT(기본 300통), 넘치는 건은 Gmail과 같은 방식으로 다음 날 오전 발송 시각부터 이어서 보낸다.
const nodemailer = require('nodemailer');
const http = require('http');
const https = require('https');
// 중계 Worker 호출 전용 연결 풀 (HTTP/1.1, 요청마다 독립된 연결 · 끝난 연결은 재사용)
const RELAY_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 16 });
const RELAY_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 16 });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { db, blockedSets, isBlocked, normalizeEmail, getConfig } = require('../db');
const { UPLOAD_DIR } = require('../paths');
const P = require('./providers');

// 자료를 파일로 첨부할 때의 크기 상한 (Gmail 25MB · 중계 Worker 24MB 안에서 base64 팽창분을 감안)
const ATTACH_MAX_BYTES = 15 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 설정
// ---------------------------------------------------------------------------
// 발송 경로: api(Brevo+Resend) | gmail | hiworks. 지정하지 않으면 API 키가 있을 때 api, 아니면 Gmail 계정이 있을 때 gmail.
function mailProvider() {
  const p = String(getConfig('MAIL_PROVIDER') || '').trim().toLowerCase();
  if (['api', 'brevo', 'resend'].includes(p)) return 'api';
  if (p === 'gmail' || p === 'hiworks') return p;
  const c = P.providerConfig();
  if (c.brevo.key || c.resend.key || c.dryRun) return 'api';
  return getConfig('GMAIL_USER') ? 'gmail' : 'api';
}

function publicUrl() {
  const v = String(getConfig('PUBLIC_URL') || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  return v || `http://localhost:${process.env.PORT || 3000}`;
}

// 보낸 사람·회신 주소 (모든 경로 공통)
function mailConfig() {
  const provider = mailProvider();
  const gmailUser = getConfig('GMAIL_USER');
  const from = getConfig('MAIL_FROM') || (provider === 'gmail' ? gmailUser : (provider === 'hiworks' ? getConfig('SMTP_USER') : '')) || 'contact@weplatform.kr';
  return {
    provider,
    from,
    fromName: getConfig('MAIL_FROM_NAME') || '위플랫폼',
    replyTo: getConfig('MAIL_REPLY_TO') || from,
    publicUrl: publicUrl(),
    footer: getConfig('MAIL_FOOTER') || '위플랫폼 (Weplatform) · contact@weplatform.kr · https://weplatform.net',
  };
}

// SMTP 경로(gmail · hiworks) 설정 — 관리 > API 관리(DB) 우선, 없으면 환경변수
function smtpConfig() {
  const provider = mailProvider();
  const gmail = provider !== 'hiworks';
  const user = gmail ? getConfig('GMAIL_USER') : getConfig('SMTP_USER');
  const mc = mailConfig();
  return {
    provider: gmail ? 'gmail' : 'hiworks',
    host: gmail ? 'smtp.gmail.com' : (getConfig('SMTP_HOST') || 'smtps.hiworks.com'),
    port: gmail ? 465 : Number(getConfig('SMTP_PORT') || 465),
    secure: gmail ? true : String(getConfig('SMTP_SECURE') || 'true') === 'true',
    user,
    pass: gmail ? getConfig('GMAIL_APP_PASSWORD').replace(/\s+/g, '') : getConfig('SMTP_PASS'),
    fromName: mc.fromName,
    from: gmail ? (user || mc.from) : mc.from,     // Gmail은 계정에 등록되지 않은 주소를 계정 주소로 바꿔 보내므로 계정 주소를 그대로 쓴다
    replyTo: mc.replyTo,
    interval: (() => { const v = String(getConfig('MAIL_SEND_INTERVAL_MS')).trim(); return v === '' || isNaN(Number(v)) ? 200 : Math.max(0, Number(v)); })(),
    concurrency: (() => { const v = Number(getConfig('MAIL_CONCURRENCY')); return Math.min(10, Math.max(1, Number.isFinite(v) && v > 0 ? Math.floor(v) : (gmail ? 8 : 2))); })(),
    // 중계 Worker는 데이터 보관소(DATA_STORE_*)와 같은 Worker·같은 비밀키를 쓰므로, 따로 적지 않았으면 그 값을 그대로 쓴다
    relayUrl: (getConfig('MAIL_RELAY_URL') || process.env.DATA_STORE_URL || '').trim().replace(/\/+$/, ''),
    relaySecret: getConfig('MAIL_RELAY_SECRET') || String(process.env.DATA_STORE_SECRET || '').trim(),
    // ---- Gmail 분산 발송(기본 켜짐): 한 번에 한 통씩, 하루 상한을 종료 시각까지 고르게 나눈 간격(분 단위)으로 보낸다 ----
    // 스팸 분류를 줄이려고 몰아 보내지 않는다. GMAIL_SAFE_MODE=false 로 두면 예전처럼 중계 묶음 발송(빠름).
    // 한도를 넘거나 종료 시각이 지나면 남은 건은 다음 날 MAIL_SCHEDULE_HOUR시로 예약된다.
    paced: (provider === 'gmail' || provider === 'hiworks') && String(getConfig('GMAIL_SAFE_MODE') || 'true').trim().toLowerCase() !== 'false',
    ...pacedNumbers(),
    // 하이웍스 하루 상한 (관리 › API 관리의 SMTP_DAILY_LIMIT). Gmail은 GMAIL_DAILY_LIMIT
    ...(gmail ? {} : { dailyLimit: (() => { const v = Number(String(getConfig('SMTP_DAILY_LIMIT')).trim()); return Number.isFinite(v) && v >= 1 ? Math.min(5000, Math.floor(v)) : 300; })() }),
  };
}
function pacedNumbers() {
  const numCfg = (key, def, min, max) => { const raw = String(getConfig(key)).trim(); const v = Number(raw); return Math.min(max, Math.max(min, raw !== '' && Number.isFinite(v) ? v : def)); };
  const minDelaySec = numCfg('GMAIL_MIN_DELAY_SEC', 20, 0, 3600);
  return {
    minDelaySec,
    maxDelaySec: Math.max(minDelaySec, numCfg('GMAIL_MAX_DELAY_SEC', 180, 0, 3600)),
    sendEndHour: Math.floor(numCfg('GMAIL_SEND_END_HOUR', 20, 1, 24)),      // 이 시각이 지나면 그날 발송을 멈춘다
    dailyLimit: Math.floor(numCfg('GMAIL_DAILY_LIMIT', 500, 1, 2000)),      // 하루 발송 상한 (무료 Gmail은 24시간 약 500통)
  };
}

// ---------------------------------------------------------------------------
// Gmail 스팸 방지 발송 도우미
// ---------------------------------------------------------------------------
// 최근 24시간 동안 Gmail로 보낸 통수. Gmail은 달력 하루가 아니라 '지난 24시간' 단위로 막는다
// (어제 낮에 많이 보냈으면 오늘 오전에는 그만큼 덜 보낼 수 있다). 반송으로 실패 처리된 건도 Gmail은 보낸 것으로 센다.
let gmailInflight = 0;                                     // 지금 중계로 보내는 중인 통수 (아직 sent로 기록 전)
const gmailRoom = (SMTP) => (SMTP.dailyLimit ? SMTP.dailyLimit - gmailSentToday(SMTP.provider) - gmailInflight : Infinity);
const GMAIL_WINDOW_SQL = "provider = ? AND status IN ('sent', 'failed') AND sent_at IS NOT NULL AND sent_at >= datetime('now', 'localtime', '-24 hours')";
// 하이웍스는 달력 하루(오늘 0시부터) 단위로 센다
const DAY_SQL = "provider = ? AND status IN ('sent', 'failed') AND sent_at IS NOT NULL AND sent_at >= date('now', 'localtime')";
// provider: 'gmail' | 'hiworks' (생략하면 지금 쓰는 발송 경로)
const gmailSentToday = (provider) => { const p = provider || smtpConfig().provider; return db.prepare(`SELECT COUNT(*) AS n FROM sends WHERE ${p === 'gmail' ? GMAIL_WINDOW_SQL : DAY_SQL}`).get(p).n; };
// 한도에 걸려 못 보낸 나머지 건을 언제 다시 보낼지: 다음 오전 발송 시각(MAIL_SCHEDULE_HOUR시, 기본 9시).
//   지금이 그 시각 전이면 오늘, 지났으면 내일. Gmail은 그 시각에도 24시간 창(우리 기록)이 차 있으면 자리가 나는 시각까지 더 미룬다.
const GMAIL_NIGHT_HOUR = 20;
function gmailResumeTime(SMTP, want) {
  if (SMTP.provider !== 'gmail') return P.nextScheduleTime();          // 하이웍스: 다음 날 오전 발송 시각부터
  const startHour = P.providerConfig().startHour;
  const p = (n) => String(n).padStart(2, '0');
  const fmtLocal = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
  let d = new Date();
  if (d.getHours() >= startHour) d.setDate(d.getDate() + 1);
  d.setHours(startHour, 0, 0, 0);
  // 그 시각 기준 24시간 안에 보낸 기록 → 자리가 모자라면 오래된 것부터 빠지는 시각까지 미룬다
  const since = fmtLocal(new Date(d.getTime() - 24 * 3600e3));
  const times = db.prepare("SELECT sent_at FROM sends WHERE provider = ? AND status IN ('sent', 'failed') AND sent_at IS NOT NULL AND sent_at > ? ORDER BY sent_at").all(SMTP.provider, since).map((r) => r.sent_at);
  const need = Math.min(Math.max(1, want), 50) - (SMTP.dailyLimit - times.length);
  if (need > 0) {
    const t = Date.parse(String(times[Math.min(need, times.length) - 1]).replace(' ', 'T')) + 24 * 3600e3 + 2 * 60e3;
    if (t > d.getTime()) d = new Date(t);
  }
  if (d.getHours() >= GMAIL_NIGHT_HOUR) { d.setDate(d.getDate() + 1); d.setHours(startHour, 0, 0, 0); }
  return fmtLocal(d);
}
// Gmail이 거절했을 때 다시 보낼 시각: 24시간 전에 보낸 메일이 빠져 자리가 나기 시작하는 시각(최대 50통 자리 기준).
// 그 시각이 오늘 발송 종료 시각(20시) 전이면 오늘 바로, 아니면 다음 날 오전 발송 시각부터 (그때도 막히면 다시 이 계산)
function gmailRefusedRetryTime(SMTP, want) {
  if (SMTP.provider !== 'gmail') return P.nextScheduleTime();
  const startHour = P.providerConfig().startHour;
  const p = (n) => String(n).padStart(2, '0');
  const fmtLocal = (d) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
  const times = db.prepare(`SELECT sent_at FROM sends WHERE ${GMAIL_WINDOW_SQL} ORDER BY sent_at`).all(SMTP.provider).map((r) => r.sent_at);
  const need = Math.min(Math.max(1, want), 50, Math.max(1, times.length));
  let d = times.length ? new Date(Date.parse(String(times[need - 1]).replace(' ', 'T')) + 24 * 3600e3 + 2 * 60e3) : new Date(Date.now() + 30 * 60e3);
  if (d.getTime() <= Date.now()) d = new Date(Date.now() + 30 * 60e3);   // 우리 기록상 자리가 있는데도 거절 → 30분 뒤 다시
  if (d.getHours() < startHour) d.setHours(startHour, 0, 0, 0);
  if (d.getHours() >= (SMTP.sendEndHour || 20)) { d.setDate(d.getDate() + 1); d.setHours(startHour, 0, 0, 0); }
  return fmtLocal(d);
}

// 여러 캠페인이 동시에 돌아도 전체로 한 번에 한 통만, 정해진 간격으로 나가게 한 줄로 세운다
let pacedLock = Promise.resolve();
let nextPacedAt = 0;
function pacedSlot(fn) {
  const run = pacedLock.then(async () => {
    const wait = nextPacedAt - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    return fn();
  });
  pacedLock = run.catch(() => {});
  return run;
}
// 다음 한 통까지 기다릴 시간: (종료 시각까지 남은 시간 ÷ 오늘 더 보낼 수 있는 통수)를 최소~최대 간격 안으로 맞추고 ±25% 흔든다
// → 아침 9시에 시작하면 500통을 저녁까지 약 80초 간격으로 고르게, 늦게 시작하면 간격을 좁혀 그날 최대한 보낸다
function randomDelayMs(SMTP) {
  const end = new Date(); end.setHours(SMTP.sendEndHour || 20, 0, 0, 0);
  const left = end.getTime() - Date.now();
  const room = (SMTP.dailyLimit || 500) - gmailSentToday(SMTP.provider);
  let base = left > 0 && room > 0 ? left / room : SMTP.minDelaySec * 1000;
  base = Math.min(SMTP.maxDelaySec * 1000, Math.max(SMTP.minDelaySec * 1000, base));
  return Math.round(base * (0.75 + Math.random() * 0.5));
}
const pastSendEnd = (SMTP) => new Date().getHours() >= (SMTP.sendEndHour || 24);
// Render 무료 플랜은 15분 동안 접속이 없으면 서버를 재운다. 천천히 보내는 동안에는 9분마다 자기 주소를 불러 깨어 있게 한다.
let keepAliveTimer = null, keepAliveUsers = 0;
function startKeepAlive() {
  keepAliveUsers++;
  const base = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (keepAliveTimer || !base) return;
  keepAliveTimer = setInterval(() => { fetch(base + '/healthz', { signal: AbortSignal.timeout(20000) }).catch(() => {}); }, 9 * 60 * 1000);
}
function stopKeepAlive() {
  keepAliveUsers = Math.max(0, keepAliveUsers - 1);
  if (!keepAliveUsers && keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}
// 메일 앱의 "수신거부" 버튼용 헤더: 한 번 누르면 바로 처리(https, POST /u/:token) · 회신 주소로 unsubscribe 메일
function unsubHeaders(unsubUrl, address) {
  const parts = [];
  if (/^https:\/\//.test(unsubUrl)) parts.push(`<${unsubUrl}>`);
  if (address) parts.push(`<mailto:${address}?subject=unsubscribe>`);
  if (!parts.length) return {};
  const h = { 'List-Unsubscribe': parts.join(', ') };
  if (/^https:\/\//.test(unsubUrl)) h['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  return h;
}

// 화면·상태 표시용
function mailStatus() {
  const mc = mailConfig();
  const q = P.quotaStatus();
  const smtp = smtpConfig();
  const api = mc.provider === 'api';
  return {
    provider: mc.provider,
    providerName: api ? 'Brevo + Resend' : (mc.provider === 'gmail' ? 'Gmail' : '하이웍스'),
    from: mc.from, fromName: mc.fromName, replyTo: mc.replyTo, publicUrl: mc.publicUrl,
    configured: api ? q.configured : !!(smtp.user && smtp.pass),
    quota: q,
    // SMTP 경로일 때의 접속 정보 (화면 호환)
    user: api ? mc.from : smtp.user, host: api ? 'api.brevo.com / api.resend.com' : smtp.host, port: api ? 443 : smtp.port,
    mode: api ? 'api' : (smtp.relayUrl ? 'relay' : 'direct'), relayUrl: smtp.relayUrl,
    concurrency: smtp.concurrency, interval: smtp.interval,
    paced: smtp.paced, minDelaySec: smtp.minDelaySec, maxDelaySec: smtp.maxDelaySec, dailyLimit: smtp.dailyLimit,
  };
}
const smtpStatus = mailStatus;

// ---------------------------------------------------------------------------
// 링크(자료 다운로드 · 수신거부) 토큰 — 공개 경로 /d/:token, /u/:token 에서 검증
// ---------------------------------------------------------------------------
const SECRET = process.env.SESSION_SECRET || 'weplatform-dev-secret';
const b64u = (s) => Buffer.from(String(s), 'utf8').toString('base64url');
const sign = (payload) => crypto.createHmac('sha256', SECRET).update(payload).digest('base64url').slice(0, 16);
function makeToken(kind, parts) { const payload = `${kind}.${parts.join('.')}`; return `${b64u(payload)}.${sign(payload)}`; }
function readToken(token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig) return null;
  let payload;
  try { payload = Buffer.from(body, 'base64url').toString('utf8'); } catch { return null; }
  const expect = sign(payload);
  if (expect.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(sig))) return null;
  const [kind, ...rest] = payload.split('.');
  return { kind, parts: rest };
}
const docLink = (docId, sendId) => `${publicUrl()}/d/${makeToken('d', [docId, sendId || 0])}`;
const unsubLink = (sendId, email) => `${publicUrl()}/u/${makeToken('u', [sendId || 0, b64u(email || '')])}`;

// ---------------------------------------------------------------------------
// 본문 만들기
// ---------------------------------------------------------------------------
function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// {{업체명}} 과 {담당자명} 두 형식 모두 치환. 한 겹 중괄호는 아는 이름일 때만 바꾸고 나머지는 그대로 둔다
function applyTemplate(text, vars) {
  return String(text || '').replace(/\{\{\s*([^{}]+?)\s*\}\}|\{\s*([가-힣A-Za-z_]+)\s*\}/g, (m, dbl, single) => {
    if (dbl !== undefined) return vars[dbl] !== undefined ? vars[dbl] : '';
    return vars[single] !== undefined ? vars[single] : m;
  });
}
// 수신자별 치환 값
function mailVars({ company, contact, industry, sender, docUrl, unsubUrl }) {
  return {
    '업체명': company || '담당자', '회사명': company || '담당자', '브랜드명': company || '귀사',
    '담당자명': contact || '담당자', '담당자': contact || '담당자',
    '업종': industry || '', '발송자': sender || '',
    '자료링크': docUrl || '', '수신거부링크': unsubUrl || '',
  };
}
const LINK_TOKEN = /\{\{?\s*자료링크\s*\}?\}/;
// 양식에 들어 있는 첨부 안내 문장. 자료를 고르면 링크 안내로 바뀌고, 첨부 발송이면 그대로, 자료가 없으면 빠진다
const ATTACH_NOTE = /자세한 내용은 첨부(?:한|된)? ?(회사소개서|자료|레퍼런스|파일)[^\n]*참고해 ?주세요\.?/;
// 자료가 선택됐는데 본문에 {자료링크}가 없으면 첨부 안내 문장을 링크 안내로 바꾸거나, 끝에 링크 줄을 붙인다
function ensureDocLink(body, docTitle) {
  let b = String(body || '');
  if (LINK_TOKEN.test(b)) return b;
  const re = ATTACH_NOTE;
  if (re.test(b)) return b.replace(re, (m, what) => `아래 링크에서 ${what}를 확인해 주세요.\n{자료링크}`);
  return b.trimEnd() + `\n\n▶ ${docTitle || '회사소개서'} 보기: {자료링크}`;
}
// 자료를 고르지 않았으면 양식에 들어 있는 링크 안내 줄과 {자료링크} 줄을 뺀다 (빈 링크가 나가지 않게)
function stripDocLink(body) {
  const lines = String(body || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (ATTACH_NOTE.test(l) && l.replace(ATTACH_NOTE, '').trim() === '') continue;   // 자료가 없으면 '첨부한 회사소개서를 참고해 주세요' 한 줄도 뺀다
    if (LINK_TOKEN.test(l) && l.replace(LINK_TOKEN, '').replace(/[▶:\s]/g, '').replace(/보기|회사소개서|자료|레퍼런스/g, '') === '') {
      if (out.length && /아래 링크에서 .*확인해 ?주세요/.test(out[out.length - 1])) out.pop();
      continue;
    }
    out.push(l.replace(LINK_TOKEN, ''));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
// 자료를 파일로 첨부할 때 쓰는 파일 정보 (파일이 없으면 null)
function docFile(doc) {
  if (!doc || !doc.stored) return null;
  const p = path.join(UPLOAD_DIR, doc.stored);
  let size = Number(doc.size) || 0;
  try { size = fs.statSync(p).size; } catch { return null; }
  return { filename: doc.filename || `${doc.title || '자료'}.pdf`, path: p, contentType: doc.mime || 'application/pdf', size };
}
// 첨부 모드: 링크 줄은 빼고, 본문에 첨부 안내가 없으면 한 줄 붙인다
function ensureDocAttach(body, doc) {
  // 양식의 링크 안내 문장을 첨부 안내로 바꾼 뒤 {자료링크} 줄을 뺀다
  const b = stripDocLink(String(body || '')
    .replace(/아래 링크로 보내드립니다/g, '첨부 파일로 보내드립니다')
    .replace(/아래 링크에서 ([^\n.]{1,30}?)(을|를)? ?확인해 ?주세요\.?/g, '첨부한 $1$2 확인해 주세요.'));
  if (/첨부/.test(b)) return b;
  return b.trimEnd() + `\n\n▶ ${doc.title || '회사소개서'}를 파일로 첨부합니다. (${doc.filename || 'PDF'})`;
}
const URL_RE = /(https?:\/\/[^\s<>"']+[^\s<>"'.,)])/g;
function bodyToHtml(body, vars, footerHtml = '') {
  const t = applyTemplate(body, vars);
  if (/<\/?[a-z][\s\S]*>/i.test(t)) return t + footerHtml;      // 이미 HTML이면 그대로
  const html = escapeHtml(t).replace(URL_RE, (u) => `<a href="${u}" style="color:#1a73e8">${u}</a>`);
  return `<div style="font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;font-size:14px;line-height:1.7;color:#222;white-space:pre-wrap">${html}</div>${footerHtml}`;
}
function footerParts(mc, unsubUrl) {
  const text = `\n\n--\n${mc.footer}\n본 메일은 ${mc.from}에서 발송되었습니다. 수신을 원하지 않으시면 아래 링크를 눌러 주세요.\n${unsubUrl}`;
  const html = `<div style="margin-top:28px;padding-top:12px;border-top:1px solid #e5e5e5;font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;font-size:11px;line-height:1.7;color:#8a8f94">${escapeHtml(mc.footer).replace(URL_RE, (u) => `<a href="${u}" style="color:#8a8f94">${u}</a>`)}<br>본 메일은 ${escapeHtml(mc.from)}에서 발송되었습니다. 수신을 원하지 않으시면 <a href="${unsubUrl}" style="color:#8a8f94">수신거부</a>를 눌러 주세요.</div>`;
  return { text, html };
}
const AD_MARK = /^\s*\(광고\)/;

// 발송 1건의 제목·본문. s = sends 행, camp = campaigns 행, doc = documents 행(없으면 null)
// camp.attach_file 이 1이면 자료를 다운로드 링크 대신 파일로 첨부한다 (attachment 에 파일 정보가 들어간다)
function buildContent(camp, s, doc, mc, { test = false } = {}) {
  const attachment = doc && camp.attach_file ? docFile(doc) : null;
  const docUrl = doc && !attachment ? docLink(doc.id, s.id || 0) : '';
  const unsubUrl = unsubLink(s.id || 0, s.email);
  const vars = mailVars({ company: s.company_name, contact: s.contact_name, industry: s.industry, sender: camp.sender_name || mc.fromName, docUrl, unsubUrl });
  let subject = applyTemplate(camp.subject, vars);
  if (camp.ad_mark && !AD_MARK.test(subject)) subject = '(광고) ' + subject;
  if (test) subject = '[테스트] ' + subject;
  const body = attachment ? ensureDocAttach(camp.body, doc) : (doc ? ensureDocLink(camp.body, doc.title) : stripDocLink(camp.body));
  const foot = footerParts(mc, unsubUrl);
  return {
    subject,
    html: bodyToHtml(body, vars, foot.html),
    text: applyTemplate(body, vars).replace(/<[^>]+>/g, '') + foot.text,
    attachment,
  };
}
// 첨부 발송이 가능한지 미리 확인 (파일 유무·크기). 문제가 있으면 안내 문장을 돌려준다.
function attachProblem(doc) {
  const f = docFile(doc);
  if (!f) return `첨부할 파일을 찾을 수 없습니다 (${doc && doc.filename ? doc.filename : '자료'}). 관리 › 자료에서 파일을 다시 올려 주세요.`;
  if (f.size > ATTACH_MAX_BYTES) return `첨부 파일이 너무 큽니다 (${(f.size / 1048576).toFixed(1)}MB, 최대 ${ATTACH_MAX_BYTES / 1048576}MB). 파일을 줄이거나 다운로드 링크로 보내 주세요.`;
  return '';
}
// nodemailer 메일 객체에 첨부를 붙인다. placeholder 를 주면 실제 파일 대신 그 바이트를 넣는다 (중계 공통 첨부용)
function withAttachment(mail, attachment, placeholder) {
  if (!attachment) return mail;
  return { ...mail, attachments: [{ filename: attachment.filename, contentType: attachment.contentType, ...(placeholder ? { content: placeholder } : { path: attachment.path }) }] };
}

// ---------------------------------------------------------------------------
// 캠페인 생성: recipients = [{email, name, company_id, industry, contact_name, website}]
// ---------------------------------------------------------------------------
function createCampaign({ kind, industry, document, senderName, senderEmail, subject, body, recipients, excludeAdvertisers, adMark, attachFile }) {
  const sets = blockedSets();
  const advDomains = new Set(), advNames = new Set(), advEmails = new Set();
  if (excludeAdvertisers) {
    const { normalizeDomain, splitEmails } = require('../db');
    for (const a of db.prepare('SELECT name, website, email FROM advertisers').all()) {
      if (a.name) advNames.add(a.name.replace(/\s+/g, '').toLowerCase());
      const d = normalizeDomain(a.website); if (d) advDomains.add(d);
      for (const e of splitEmails(a.email)) advEmails.add(e);
    }
  }
  const seen = new Set();
  const insertCampaign = db.prepare(`INSERT INTO campaigns(kind, industry, document_id, document_title, sender_name, sender_email, subject, body, total, status, ad_mark, attach_file)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`);
  const insertSend = db.prepare(`INSERT INTO sends(campaign_id, company_id, company_name, email, industry, status, error, contact_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  db.exec('BEGIN');
  try {
    const r = insertCampaign.run(kind, industry || '', document ? document.id : null, document ? document.title : '', senderName || '', senderEmail || '', subject, body || '', 0, adMark ? 1 : 0, attachFile && document ? 1 : 0);
    const cid = Number(r.lastInsertRowid);
    let total = 0, skipped = 0;
    for (const rc of recipients) {
      const email = normalizeEmail(rc.email);
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
      if (seen.has(email)) continue;
      seen.add(email);
      let reason = isBlocked(sets, { name: rc.name, website: rc.website, email });
      if (!reason && excludeAdvertisers) {
        const n = (rc.name || '').replace(/\s+/g, '').toLowerCase();
        const ed = email.split('@')[1];
        if ((n && advNames.has(n)) || advEmails.has(email) || (ed && advDomains.has(ed))) reason = '기광고주';
      }
      if (reason) { insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'skipped', `제외: ${reason}`, rc.contact_name || ''); skipped++; }
      else { insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'queued', '', rc.contact_name || ''); total++; }
    }
    db.prepare('UPDATE campaigns SET total = ?, skipped = ? WHERE id = ?').run(total, skipped, cid);
    db.exec('COMMIT');
    return { id: cid, total, skipped };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 이미 끝남 */ }
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 발송 실행
// ---------------------------------------------------------------------------
const running = new Set();
const tx = (fn) => { db.exec('BEGIN'); try { fn(); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* noop */ } throw e; } };
const setCampaignError = (cid, msg) => db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(String(msg).slice(0, 500), cid);

// 발송은 요청과 별개로 돌아가므로, 어떤 오류가 나도 서버가 멈추지 않게 여기서 모두 받는다
async function runCampaign(cid) {
  if (running.has(cid)) return;
  running.add(cid);
  startKeepAlive();                               // Render 무료 서버가 발송 도중 잠들지 않게 (9분마다 자기 주소 호출)
  try {
    const camp = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(cid);
    if (!camp) return;
    const doc = camp.document_id ? db.prepare('SELECT * FROM documents WHERE id = ?').get(camp.document_id) : null;
    if (camp.attach_file && doc) {
      const problem = attachProblem(doc);
      if (problem) { setCampaignError(cid, problem); return; }
    }
    db.prepare("UPDATE campaigns SET status = 'sending', error = '' WHERE id = ?").run(cid);
    if (mailProvider() === 'api') await runApiCampaign(cid, camp, doc);
    else await runSmtpCampaign(cid, camp, doc);
  } catch (e) {
    console.error('[mailer] 발송 중 예기치 못한 오류:', e);
    try { setCampaignError(cid, '발송 중 오류: ' + ((e && e.message) || e)); } catch { /* noop */ }
  } finally { running.delete(cid); stopKeepAlive(); }
}

// 캠페인 마무리: 예약 건이 남았으면 scheduled, 보류 건만 남았으면 held, 아니면 done
function finishCampaign(cid) {
  const left = db.prepare("SELECT COUNT(*) AS n, MIN(scheduled_at) AS next FROM sends WHERE campaign_id = ? AND status = 'scheduled'").get(cid);
  const held = db.prepare("SELECT COUNT(*) AS n FROM sends WHERE campaign_id = ? AND status = 'held'").get(cid).n;
  if (left.n > 0) db.prepare("UPDATE campaigns SET status = 'scheduled', scheduled_at = ?, error = '' WHERE id = ?").run(left.next, cid);
  else if (held > 0) db.prepare("UPDATE campaigns SET status = 'held', scheduled_at = NULL, error = '' WHERE id = ?").run(cid);
  else db.prepare("UPDATE campaigns SET status = 'done', scheduled_at = NULL, finished_at = datetime('now','localtime') WHERE id = ?").run(cid);
}

// ---- Brevo → Resend 배정 후 묶음 API 호출 ----
async function runApiCampaign(cid, camp, doc) {
  const mc = mailConfig();
  const cfg = P.providerConfig();
  const queue = db.prepare("SELECT * FROM sends WHERE campaign_id = ? AND status = 'queued' ORDER BY id").all(cid);
  if (!queue.length) { finishCampaign(cid); return; }
  const q = P.quotaStatus();
  if (!q.configured) { setCampaignError(cid, 'Brevo 또는 Resend API 키가 설정되지 않았습니다. 관리 › API 관리에서 등록해 주세요.'); return; }

  // 오늘 남은 한도만큼 Brevo → Resend 순서로 나누고, 넘치는 건은 예약
  const plan = { brevo: [], resend: [] };
  let i = 0;
  for (; i < queue.length && plan.brevo.length < q.brevo.remaining; i++) plan.brevo.push(queue[i]);
  for (; i < queue.length && plan.resend.length < q.resend.remaining; i++) plan.resend.push(queue[i]);
  const overflow = queue.slice(i);
  if (overflow.length) scheduleSends(overflow, P.nextScheduleTime());

  const from = { name: camp.sender_name || mc.fromName, email: mc.from, replyTo: (camp.sender_email && camp.sender_email !== mc.from ? camp.sender_email : mc.replyTo) || undefined };
  let fatal = null;
  for (const provider of ['brevo', 'resend']) {
    let list = plan[provider];
    if (!list.length) continue;
    const chunkSize = provider === 'brevo' ? P.BREVO_CHUNK : P.RESEND_CHUNK;
    while (list.length && !fatal) {
      const chunk = list.splice(0, chunkSize);
      const messages = chunk.map((s) => ({ ...buildContent(camp, s, doc, mc), to: s.email, toName: s.contact_name || s.company_name || undefined, ref: `wp-${s.id}`, tag: camp.kind }));
      let results;
      try {
        results = provider === 'brevo' ? await P.brevoSendBatch(from, messages) : await P.resendSendBatch(from, messages);
      } catch (e) {
        const kind = e.kind || 'request';
        // 남은 건을 Resend로 넘긴다 (Resend의 오늘 남은 한도를 넘는 건은 다음 발송 시각으로 예약)
        const handOver = (why) => {
          const rest = [...chunk, ...list]; list = [];
          const room = Math.max(0, q.resend.remaining - plan.resend.length);
          plan.resend.push(...rest.slice(0, room));
          if (rest.length > room) scheduleSends(rest.slice(room), P.nextScheduleTime());
          console.warn(`[mailer] Brevo ${why} → ${Math.min(room, rest.length)}건 Resend로 넘김${rest.length > room ? `, ${rest.length - room}건 예약` : ''}`);
        };
        if (kind === 'quota') {
          // 이 발송사의 오늘 한도가 끝났다: 나머지는 다른 발송사(가능하면)나 예약으로 넘긴다
          if (provider === 'brevo' && q.resend.configured) { handOver('한도 초과'); continue; }
          const rest = [...chunk, ...list]; list = [];
          scheduleSends(rest, P.nextScheduleTime());
          console.warn(`[mailer] ${P.label(provider)} 한도 초과 → ${rest.length}건 예약`);
          continue;
        }
        if ((kind === 'activation' || kind === 'auth' || kind === 'domain') && provider === 'brevo' && q.resend.configured) {
          // Brevo 계정 문제(미활성화·키 거부·도메인 거부): 잠시 Brevo를 비워 두고 이번 캠페인은 Resend로 보낸다
          P.markUnavailable('brevo', e);
          handOver(kind === 'activation' ? '계정 미활성화' : kind === 'auth' ? 'API 키 거부' : '보낸 사람 거부');
          continue;
        }
        if (kind === 'auth' || kind === 'domain' || kind === 'network' || kind === 'activation') {
          // 모든 수신자에게 같은 이유로 실패한다: 캠페인을 멈추고 이 묶음은 대기 상태로 남긴다
          fatal = e.message; list = [];
          continue;
        }
        if (kind === 'rate' || kind === 'server') {
          // 일시 오류: 잠시 뒤 한 번 더
          await P.sleep(3000);
          try { results = provider === 'brevo' ? await P.brevoSendBatch(from, messages) : await P.resendSendBatch(from, messages); }
          catch (e2) { markFailed(cid, chunk, e2.message); continue; }
        } else { markFailed(cid, chunk, e.message); continue; }
      }
      tx(() => {
        const ok = db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime'), provider = ?, provider_id = ?, message_id = ?, accepted = 1, error = '' WHERE id = ?");
        let sent = 0;
        chunk.forEach((s, k) => {
          const r = results[k] || { ok: false, error: '응답 없음' };
          if (r.ok) { ok.run(provider, String(r.id || ''), provider === 'brevo' ? String(r.id || '') : '', s.id); sent++; }
          else db.prepare("UPDATE sends SET status = 'failed', provider = ?, error = ? WHERE id = ?").run(provider, String(r.error || '발송 실패').slice(0, 500), s.id);
        });
        db.prepare('UPDATE campaigns SET sent = sent + ?, failed = failed + ? WHERE id = ?').run(sent, chunk.length - sent, cid);
      });
      if (provider === 'resend' && list.length) await P.sleep(600);   // 초당 2요청 제한
    }
  }
  if (fatal) { setCampaignError(cid, fatal); return; }
  finishCampaign(cid);
}

function scheduleSends(list, when) {
  if (!list.length) return;
  tx(() => { const up = db.prepare("UPDATE sends SET status = 'scheduled', scheduled_at = ?, error = '' WHERE id = ?"); for (const s of list) up.run(when, s.id); });
}
// 예약 발송: 캠페인의 대기 건 전부를 지정 시각으로 미룬다 (시각이 되면 스케줄러가 보낸다)
function scheduleCampaign(cid, when) {
  scheduleSends(db.prepare("SELECT id FROM sends WHERE campaign_id = ? AND status = 'queued'").all(cid), when);
  finishCampaign(cid);
}
function markFailed(cid, list, reason) {
  tx(() => { for (const s of list) db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(String(reason).slice(0, 500), s.id); db.prepare('UPDATE campaigns SET failed = failed + ? WHERE id = ?').run(list.length, cid); });
}

// 예전 코드가 Gmail 하루 한도 거절(5.4.5)을 '인증 실패'로 기록하고 캠페인을 멈춘 건을 되살린다: 실패 → 다음 날 예약
function repairDailyLimitFailures() {
  const rows = db.prepare("SELECT id, campaign_id FROM sends WHERE status = 'failed' AND (error LIKE '%5.4.5%' OR error LIKE '%Daily user sending limit%')").all();
  if (!rows.length) return;
  const when = P.nextScheduleTime();
  const byCamp = new Map();
  rows.forEach((r) => byCamp.set(r.campaign_id, (byCamp.get(r.campaign_id) || 0) + 1));
  tx(() => {
    const up = db.prepare("UPDATE sends SET status = 'scheduled', scheduled_at = ?, error = '' WHERE id = ?");
    for (const r of rows) up.run(when, r.id);
    for (const [cid, n] of byCamp) {
      db.prepare('UPDATE campaigns SET failed = MAX(0, failed - ?) WHERE id = ?').run(n, cid);
      const c = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(cid);
      if (!c || c.status === 'sending') continue;          // 지금 돌고 있는 캠페인은 그대로 둔다 (남은 대기 건은 발송이 처리)
      db.prepare("UPDATE sends SET status = 'scheduled', scheduled_at = ? WHERE campaign_id = ? AND status = 'queued'").run(when, cid);
      finishCampaign(cid);
    }
  });
  console.warn(`[mailer] Gmail 한도 거절로 실패 처리됐던 ${rows.length}건을 ${when} 예약으로 되돌림`);
}

// 발송 전(대기·예약·발송 중) 캠페인 본문에서 스팸 필터가 보는 '무료·무상·0원' 문구를 새 양식 문구로 바꾼다
function cleanPendingBodies() {
  const { cleanFreeWords } = require('../mail-templates');
  let n = 0;
  for (const c of db.prepare("SELECT id, subject, body FROM campaigns WHERE status IN ('queued','scheduled','sending','error')").all()) {
    const body = cleanFreeWords(c.body), subject = cleanFreeWords(c.subject);
    if (body !== c.body || subject !== c.subject) { db.prepare('UPDATE campaigns SET subject = ?, body = ? WHERE id = ?').run(subject, body, c.id); n++; }
  }
  if (n) console.warn(`[mailer] 발송 전 캠페인 ${n}건의 본문에서 무료·무상 문구를 바꿈`);
}

// 다음 예약 시각을 중계 Worker에 알려 둔다 → Worker cron이 그 시각에 잠든 서버를 깨운다 (바뀌었을 때만 보낸다)
let wakePublished = null;
async function publishWake() {
  const site = String(process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  const SMTP = smtpConfig();
  if (!site || !SMTP.relayUrl || !SMTP.relaySecret) return null;               // 로컬 개발 등
  const next = db.prepare("SELECT MIN(scheduled_at) AS t FROM sends WHERE status = 'scheduled'").get().t;
  const at = next ? Date.parse(String(next).replace(' ', 'T')) || 0 : 0;        // 서버 TZ = Asia/Seoul
  const key = at + '|' + site;
  if (key === wakePublished) return at;
  await relaySender(SMTP).setWake(at, site);
  wakePublished = key;
  return at;
}

// 예약 건 실행: 1분마다 시각이 된 예약 건을 대기로 돌리고 캠페인을 다시 돈다
function startScheduler() {
  try { repairDailyLimitFailures(); } catch (e) { console.error('[mailer] 한도 실패 건 복구 오류:', e.message); }
  try { cleanPendingBodies(); } catch (e) { console.error('[mailer] 본문 문구 정리 오류:', e.message); }
  const tick = () => {
    try {
      const due = db.prepare("SELECT DISTINCT campaign_id FROM sends WHERE status = 'scheduled' AND scheduled_at <= datetime('now','localtime')").all().map((r) => r.campaign_id);
      for (const cid of due) {
        db.prepare("UPDATE sends SET status = 'queued', scheduled_at = NULL WHERE campaign_id = ? AND status = 'scheduled' AND scheduled_at <= datetime('now','localtime')").run(cid);
        runCampaign(cid);
      }
      // 발송 중 서버가 재시작(메모리 초과·배포·절전)되어 끊긴 캠페인: 남은 대기 건부터 이어서 보낸다
      const cut = db.prepare("SELECT id FROM campaigns WHERE status = 'sending' AND EXISTS (SELECT 1 FROM sends WHERE sends.campaign_id = campaigns.id AND sends.status = 'queued')").all();
      for (const c of cut) if (!running.has(c.id)) runCampaign(c.id);
    } catch (e) { console.error('[mailer] 예약 발송 확인 오류:', e.message); }
    publishWake().catch((e) => console.warn('[mailer] 예약 깨우기 등록 실패:', e.message));
    const t = setTimeout(tick, 60 * 1000); if (t.unref) t.unref();
  };
  const first = setTimeout(tick, 15 * 1000); if (first.unref) first.unref();
}

// ---------------------------------------------------------------------------
// SMTP 경로 (Gmail 비상용 · 하이웍스 보류) — 직접 접속 또는 중계 Worker 경유
// ---------------------------------------------------------------------------
const RELAY_CONNECT_RETRIES = 8;
let lastRelayCall = null;
const lastRelay = () => lastRelayCall;
const uploadedAttachments = new Set();             // 이 서버가 켜진 뒤 Worker KV에 올린 첨부 키
const mimeBuilder = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });

function relaySender(SMTP) {
  const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  async function call(pathname, extraHeaders, body, timeoutMs = 180000) {
    let lastErr;
    const t0 = Date.now();
    const note = (attempt, ok, data, err) => { lastRelayCall = { at: new Date().toISOString(), route: pathname, attempts: attempt, ms: Date.now() - t0, ok, timing: (data && data.timing) || null, error: err ? String(err.message || err).slice(0, 160) : '' }; };
    for (let attempt = 1; attempt <= RELAY_CONNECT_RETRIES; attempt++) {
      try { const data = await callOnce(pathname, extraHeaders, body, timeoutMs); note(attempt, true, data); return data; }
      catch (e) { lastErr = e; if (e.relay !== 'connect') { note(attempt, false, null, e); throw e; } await new Promise((r) => setTimeout(r, 300)); }
    }
    note(RELAY_CONNECT_RETRIES, false, null, lastErr);
    throw lastErr;
  }
  // 내장 fetch(undici 8)는 Cloudflare와 HTTP/2 연결 하나에 모든 요청을 겹쳐 보낸다. 여러 줄이 큰 첨부 묶음을 동시에 올리면
  // Cloudflare가 그 연결의 스트림을 NGHTTP2_ENHANCE_YOUR_CALM 으로 끊어 캠페인이 멈췄다 → 요청마다 독립된 HTTP/1.1 연결로 보낸다.
  // body: Buffer 또는 Buffer 배열(공통 첨부를 복사하지 않고 조각 그대로 쓴다), 없으면 빈 본문
  async function callOnce(pathname, extraHeaders, body, timeoutMs = 180000) {
    const parts = body == null ? [] : (Array.isArray(body) ? body : [body]);
    const length = parts.reduce((n, p) => n + p.length, 0);
    const url = new URL(SMTP.relayUrl + pathname);
    const mod = url.protocol === 'http:' ? http : https;
    const { status, text } = await new Promise((resolve, reject) => {
      const req = mod.request(url, {
        method: 'POST', agent: url.protocol === 'http:' ? RELAY_HTTP_AGENT : RELAY_HTTPS_AGENT,
        headers: { Authorization: 'Bearer ' + SMTP.relaySecret, 'X-Smtp-Host': SMTP.host, 'X-Smtp-Port': String(SMTP.port), 'X-Smtp-User': b64(SMTP.user), 'X-Smtp-Pass': b64(SMTP.pass), ...extraHeaders, 'Content-Length': String(length) },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }); });
        res.on('error', fail);
      });
      const timer = setTimeout(() => req.destroy(new Error(`응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`)), timeoutMs);
      function fail(e) {
        clearTimeout(timer);
        const err = new Error('중계 서버에 연결하지 못했습니다: ' + ((e && e.message) || e)); err.relay = 'unreachable'; reject(err);
      }
      req.on('error', fail);
      for (const p of parts) req.write(p);
      req.end();
    });
    let data = {};
    try { data = JSON.parse(text); } catch { /* JSON이 아닌 응답 */ }
    if (status >= 200 && status < 300 && data.ok) return data;
    const err = new Error(data.error || `중계 서버 오류 (HTTP ${status})`);
    err.relay = status === 401 ? 'secret' : (data.stage || 'http');
    err.responseCode = data.code || undefined;
    throw err;
  }
  return {
    verify: () => call('/verify', {}, undefined),
    async sendMail(mail) {
      const info = await mimeBuilder.sendMail(mail);
      let raw = info.message.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
      if (!raw.endsWith('\r\n')) raw += '\r\n';
      return call('/send', { 'Content-Type': 'application/octet-stream', 'X-Mail-From': info.envelope.from, 'X-Rcpt-To': info.envelope.to.join(',') }, Buffer.from(raw, 'latin1'));
    },
    // shared: 공통 첨부 바이트, 또는 { key } (Worker KV에 올려 둔 첨부의 키 — 본문에 첨부를 싣지 않는다)
    async sendBatch(from, messages, shared = null, timeoutMs) {
      const meta = Buffer.from(JSON.stringify({ messages }), 'utf8');
      const head = Buffer.alloc(4); head.writeUInt32BE(meta.length);
      const headers = { 'Content-Type': 'application/octet-stream', 'X-Mail-From': from };
      if (shared && shared.key) return call('/sendbatch', { ...headers, 'X-Shared-Key': shared.key }, [head, meta], timeoutMs);
      // 공통 첨부(수 MB~15MB)를 요청마다 이어 붙여 복사하지 않고 조각 그대로 보낸다 — 동시에 여러 줄이 돌 때 메모리 봉우리를 낮춘다
      return call('/sendbatch', headers, shared ? [head, meta, shared] : [head, meta], timeoutMs);
    },
    // 공통 첨부를 Worker KV에 올린다 (30일 보관). 예전 Worker면 404로 실패 → 호출한 쪽이 예전 방식(묶음마다 첨부)으로 보낸다
    setWake: (at, url) => callOnce('/wake/set', { 'Content-Type': 'application/json' }, Buffer.from(JSON.stringify({ at, url })), 30000),
    putAttachment: (key, bytes) => callOnce('/attach/put?key=' + encodeURIComponent(key), { 'Content-Type': 'application/octet-stream' }, bytes, 180000),
    close() {},
  };
}

let transporter = null, transporterKey = '';
function getTransporter() {
  const SMTP = smtpConfig();
  if (!SMTP.user || !SMTP.pass) throw new Error(SMTP.provider === 'hiworks' ? '하이웍스 계정이 설정되지 않았습니다. 관리 › API 관리에서 로그인 아이디와 비밀번호를 등록해 주세요.' : 'Gmail 계정이 설정되지 않았습니다. 관리 › API 관리에서 Gmail 계정과 앱 비밀번호를 등록해 주세요.');
  if (SMTP.relayUrl) {
    if (!SMTP.relaySecret) throw new Error('중계 서버 주소는 있지만 중계 비밀키(MAIL_RELAY_SECRET)가 없습니다.');
    return relaySender(SMTP);
  }
  const key = JSON.stringify([SMTP.host, SMTP.port, SMTP.secure, SMTP.user, SMTP.pass, SMTP.concurrency]);
  if (!transporter || key !== transporterKey) {
    if (transporter) { try { transporter.close(); } catch { /* noop */ } }
    transporterKey = key;
    transporter = nodemailer.createTransport({ host: SMTP.host, port: SMTP.port, secure: SMTP.secure, auth: { user: SMTP.user, pass: SMTP.pass }, pool: true, maxConnections: SMTP.concurrency, maxMessages: 50, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000 });
  }
  return transporter;
}

// Gmail 하루 발송 한도 초과 (550-5.4.5 Daily user sending limit exceeded). 받는 사람 문제가 아니므로 실패로 두지 않고 다음 날로 미룬다.
const DAILY_LIMIT_RE = /5\.4\.5|daily user sending limit|sending limit exceeded/i;
const isDailyLimit = (e) => DAILY_LIMIT_RE.test(String((e && e.message) || e || ''));
const DAILY_LIMIT_MSG = 'Gmail 하루 발송 한도 초과(550 5.4.5): 무료 Gmail은 24시간에 약 500통까지만 보낼 수 있습니다.';

function explainSmtpError(e) {
  const msg = String((e && e.message) || e);
  const code = e && (e.responseCode || e.code);
  if (isDailyLimit(e)) return DAILY_LIMIT_MSG + ' 남은 건은 다음 날 자동으로 이어 보냅니다.';
  if (e && e.relay === 'unreachable') return msg + ' — 관리 › API 관리의 중계 서버 주소(MAIL_RELAY_URL)를 확인해 주세요.';
  if (e && e.relay === 'secret') return '중계 서버 인증 실패: 중계 비밀키(MAIL_RELAY_SECRET)가 Worker의 RELAY_SECRET과 다릅니다.';
  if ([534, 535].includes(Number(code)) || /(^|\s)53[45][\s-]|Username and Password not accepted|BadCredentials|Invalid login|authentication failed|Application-specific password|Access denied/i.test(msg)) {
    return '인증 실패(535): 메일 서버가 계정/비밀번호를 거부했습니다. Gmail은 16자리 앱 비밀번호와 2단계 인증을, 하이웍스는 계정 전체 주소와 POP3/SMTP 사용 설정을 확인해 주세요. (서버 응답: ' + msg.replace(/\s+/g, ' ').slice(0, 160) + ')';
  }
  if (e && e.relay === 'connect') return '중계 서버가 메일 서버에 연결하지 못했습니다: ' + msg.slice(0, 160);
  if (e && e.relay) return '발송 실패 (' + e.relay + (code ? ' ' + code : '') + '): ' + msg.slice(0, 300);
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || /timed? ?out|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    if (process.env.RENDER) return '서버 연결 실패: Render 무료 플랜은 SMTP 포트(25·465·587)를 차단합니다. 발송 경로를 api(Brevo·Resend)로 바꾸거나 중계 서버를 등록해 주세요. (' + msg.slice(0, 80) + ')';
    return '메일 서버 연결 실패: ' + msg.slice(0, 120);
  }
  return msg;
}

// 파일을 MIME base64 본문(76자마다 CRLF)으로 바꾼다. 통째로 문자열을 만들지 않고 57바이트(=76자) 단위로 써서 메모리 봉우리를 낮춘다.
function base64Lines(buf) {
  const LINE = 57 * 1024;                                    // 57바이트 → 76자, 1024줄 단위로 처리
  const lines = Math.ceil(buf.length / 57);
  const out = Buffer.allocUnsafe(Math.ceil(buf.length / 3) * 4 + lines * 2);
  let o = 0;
  for (let p = 0; p < buf.length; p += LINE) {
    const chunk = buf.subarray(p, Math.min(buf.length, p + LINE)).toString('base64');
    for (let i = 0; i < chunk.length; i += 76) { o += out.write(chunk.slice(i, i + 76), o, 'latin1'); out[o++] = 13; out[o++] = 10; }
  }
  return out.subarray(0, o);
}

async function runSmtpCampaign(cid, camp, doc) {
  const mc = mailConfig();
  const SMTP = smtpConfig();
  let t;
  try { t = getTransporter(); } catch (e) { setCampaignError(cid, e.message); return; }
  const queue = db.prepare("SELECT * FROM sends WHERE campaign_id = ? AND status = 'queued' ORDER BY id").all(cid);
  const fromName = camp.sender_name || mc.fromName;
  const replyTo = (camp.sender_email && camp.sender_email !== SMTP.from ? camp.sender_email : mc.replyTo) || undefined;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const buildMail = (s, placeholder) => {
    const c = buildContent(camp, s, doc, mc);
    // Message-ID 도메인은 실제 보낸 사람(Gmail 계정) 도메인과 맞춘다 — 보낸 사람과 다른 도메인이면 스팸 점수가 오른다
    const messageId = `<wp.${s.id}.${crypto.randomBytes(6).toString('hex')}@${String(SMTP.from || mc.from).split('@')[1] || 'weplatform.kr'}>`;
    const headers = unsubHeaders(unsubLink(s.id || 0, s.email), replyTo || SMTP.from);
    return withAttachment({ messageId, from: `"${fromName}" <${SMTP.from}>`, to: s.email, replyTo, subject: c.subject, html: c.html, text: c.text, headers }, c.attachment, placeholder);
  };
  // 중계 묶음 발송의 공통 첨부: 파일을 한 번만 base64로 만들어 묶음마다 한 번씩만 전송한다.
  // 각 메일은 자리표시 바이트로 MIME을 만든 뒤 그 자리에서 둘로 쪼개고(pre/post), Worker가 사이에 공통 첨부를 끼워 보낸다.
  const attachment = camp.attach_file && doc ? docFile(doc) : null;
  const placeholder = attachment ? crypto.randomBytes(48) : null;              // base64 64자 → 한 줄
  const placeholderB64 = placeholder ? placeholder.toString('base64') : '';
  const sharedAttachment = attachment ? base64Lines(fs.readFileSync(attachment.path)) : null;
  // 중계 Worker에 첨부를 한 번만 올리고 묶음마다 키만 보낸다. 예전에는 묶음(2통)마다 10MB PDF의 base64(≈14MB)를
  // Render에서 다시 올려, 한 캠페인에 수 GB씩 Render 무료 전송량(월 5GB)을 써서 서비스가 정지됐다.
  let sharedRef = sharedAttachment;
  if (sharedAttachment && typeof t.putAttachment === 'function') {
    const key = 'att-' + crypto.createHash('sha256').update(sharedAttachment).digest('hex').slice(0, 40);
    if (uploadedAttachments.has(key)) sharedRef = { key };
    else {
      try { await t.putAttachment(key, sharedAttachment); uploadedAttachments.add(key); sharedRef = { key }; }
      catch (e) { console.warn('[mailer] 첨부 보관 실패 → 묶음마다 첨부를 함께 보냅니다:', e.message); }
    }
  }
  // 묶음 발송: 키로 보냈는데 Worker가 첨부를 못 찾으면(보관 만료 등) 다시 올리고 한 번 더 보낸다
  const sendWithShared = async (messages, timeoutMs) => {
    const needs = messages.some((m) => m.shared);
    if (!needs) return t.sendBatch(SMTP.from, messages, null, timeoutMs);
    try { return await t.sendBatch(SMTP.from, messages, sharedRef, timeoutMs); }
    catch (e) {
      if (!(sharedRef && sharedRef.key && e.relay === 'shared-missing')) throw e;
      try { await t.putAttachment(sharedRef.key, sharedAttachment); }
      catch { uploadedAttachments.delete(sharedRef.key); sharedRef = sharedAttachment; }
      return t.sendBatch(SMTP.from, messages, sharedRef, timeoutMs);
    }
  };
  // 첨부가 있으면 메일 하나에 수십 초가 걸리고(10MB ≈ 1분) 중계 Worker도 요청마다 첨부(base64)를 통째로 들고 있어야 하므로,
  // 묶음 크기와 동시 줄 수를 첨부 크기에 맞춰 줄인다 (서버 512MB · Worker 128MB 안에서 돌게).
  const perMailMs = Math.ceil(1500 + (attachment ? attachment.size / 1048576 * 6500 : 0));
  const lanes = Math.max(1, Math.min(SMTP.concurrency, Math.max(1, queue.length), sharedAttachment ? Math.max(1, Math.floor(48 * 1048576 / sharedAttachment.length)) : SMTP.concurrency));
  const batchTimeoutMs = (n) => Math.ceil(Math.max(180000, 60000 + n * perMailMs * 2));   // AbortSignal.timeout 은 정수만 받는다
  let aborted = false;
  let limited = false;                                     // Gmail 하루 한도에 걸림 → 더 보내지 않고 남은 건을 다음 날로 예약
  const stop = (reason) => { if (!aborted) setCampaignError(cid, reason); aborted = true; };
  let refused = false;                                     // Gmail이 직접 거절(5.4.5) — 우리 기록보다 Gmail이 세는 양이 많거나 계정 한도가 줄어든 경우
  const deferRest = () => {
    const rest = db.prepare("SELECT * FROM sends WHERE campaign_id = ? AND status = 'queued' ORDER BY id").all(cid);
    const when = refused ? gmailRefusedRetryTime(SMTP, rest.length) : gmailResumeTime(SMTP, rest.length);
    scheduleSends(rest, when);
    console.warn(`[mailer] ${SMTP.provider} 발송 상한 도달 → ${rest.length}건 ${when}에 이어서 발송`);
  };
  const isFatal = (e, reason) => /인증 실패\(535\)/.test(reason) || (e && ['unreachable', 'secret', 'connect'].includes(e.relay));
  const isTemporary = (e) => { const c = Number(e && e.responseCode); return c >= 400 && c < 500; };

  if (SMTP.paced) {
    // ---- Gmail 분산 발송: 한 통씩, 하루 상한을 종료 시각까지 고르게 나눈 간격. 한도·종료 시각을 넘으면 남은 건은 다음 날 아침으로 예약 ----
    const viaRelay = !!SMTP.relayUrl && typeof t.sendBatch === 'function';
    const sendOne = async (s) => {
      const mail = buildMail(s, viaRelay ? placeholder : null);
      db.prepare('UPDATE sends SET message_id = ?, provider = ? WHERE id = ?').run(mail.messageId, SMTP.provider, s.id);
      for (let attempt = 1; ; attempt++) {
        try {
          if (viaRelay) {
            const info = await mimeBuilder.sendMail(mail);
            let raw = info.message.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
            if (!raw.endsWith('\r\n')) raw += '\r\n';
            const at = placeholderB64 ? raw.indexOf(placeholderB64) : -1;
            const msg = at >= 0 ? { to: mail.to, pre: raw.slice(0, at), post: raw.slice(at + placeholderB64.length), shared: true } : { to: mail.to, pre: raw, post: '', shared: false };
            const res = await sendWithShared([msg], batchTimeoutMs(1));
            const r = Array.isArray(res.results) ? res.results[0] : null;
            if (r && r.ok) return;
            const err = new Error(r ? (r.error || '발송 실패') : '중계 서버가 발송 결과를 돌려주지 않았습니다.');
            err.relay = r ? (r.stage || 'http') : 'http';
            err.responseCode = (r && r.code) || undefined;
            err.temp = !!(r && r.temp);
            err.ambiguous = !r || !!r.ambiguous;
            throw err;
          }
          await t.sendMail(mail);
          return;
        } catch (e) {
          const temp = e.temp || (!e.relay && isTemporary(e));
          if (attempt >= 3 || !temp || e.ambiguous) throw e;
          await sleep(30000 * attempt);            // 일시 거절(4xx)은 30초·60초 쉬고 다시
        }
      }
    };
    let limitHit = false;
    startKeepAlive();
    try {
      for (const s of queue) {
        const outcome = await pacedSlot(async () => {
          if (aborted) return 'stop';
          const cur = db.prepare('SELECT status FROM campaigns WHERE id = ?').get(cid);
          if (!cur) { aborted = true; return 'stop'; }                         // 발송 내역을 지운 경우
          if (gmailSentToday(SMTP.provider) >= SMTP.dailyLimit) return 'limit';
          if (pastSendEnd(SMTP)) return 'limit';                                // 종료 시각이 지났으면 오늘은 여기까지 → 다음 날 아침
          const row = db.prepare('SELECT status FROM sends WHERE id = ?').get(s.id);
          if (!row || row.status !== 'queued') return 'skip';                   // 그 사이 다른 곳에서 처리된 건
          let result = 'ok';
          try {
            await sendOne(s);
            db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime'), accepted = 1 WHERE id = ?").run(s.id);
            db.prepare('UPDATE campaigns SET sent = sent + 1 WHERE id = ?').run(cid);
          } catch (e) {
            if (isDailyLimit(e)) { limited = true; refused = true; nextPacedAt = Date.now(); return 'limit'; }
            const reason = explainSmtpError(e) + (e && e.ambiguous ? ' (전달 여부를 확인하지 못해 중복 발송을 막으려고 자동 재시도하지 않았습니다.)' : '');
            db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id);
            db.prepare('UPDATE campaigns SET failed = failed + 1 WHERE id = ?').run(cid);
            if (isFatal(e, reason)) { stop(reason); result = 'stop'; }
          }
          nextPacedAt = Date.now() + randomDelayMs(SMTP);
          return result;
        });
        if (outcome === 'limit') { limitHit = true; break; }
        if (outcome === 'stop') break;
      }
    } finally { stopKeepAlive(); }
    if (limitHit && !aborted) { limited = false; deferRest(); }
  } else if (SMTP.relayUrl && typeof t.sendBatch === 'function') {
    // 중계 서버: 한 번의 접속·로그인으로 여러 통
    const pending = queue.slice();
    const attempts = new Map();
    // 묶음 크기: 중계 요청 하나가 시간 제한 안에 끝나게 잡는다 (첨부가 크면 묶음도 작아진다)
    const chunkSize = Math.max(1, Math.min(20, Math.ceil(queue.length / lanes), Math.floor(150000 / perMailMs)));
    let cooldownUntil = 0, stalls = 0;
    // 하루 상한(GMAIL_DAILY_LIMIT)까지만 보내고 넘는 분량은 다음 날 MAIL_SCHEDULE_HOUR시로 넘긴다 — 여러 캠페인이 동시에 돌아도 합쳐서 센다
    async function worker() {
      while (!aborted && !limited) {
        if (cooldownUntil > Date.now()) await sleep(cooldownUntil - Date.now());
        if (!pending.length || limited) return;
        const room = gmailRoom(SMTP);
        if (room <= 0) { limited = true; return; }
        const chunk = pending.splice(0, Math.min(chunkSize, room));
        gmailInflight += chunk.length;
        let quit;
        try { quit = await sendChunk(chunk); } finally { gmailInflight -= chunk.length; }
        if (quit) return;
      }
    }
    // 묶음 하나를 보낸다. true를 돌려주면 이 줄(lane)은 멈춘다
    async function sendChunk(chunk) {
      const mails = chunk.map((s) => buildMail(s, placeholder));
      const messages = [];
      for (const mail of mails) {
        const info = await mimeBuilder.sendMail(mail);
        let raw = info.message.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
        if (!raw.endsWith('\r\n')) raw += '\r\n';
        const at = placeholderB64 ? raw.indexOf(placeholderB64) : -1;
        if (at >= 0) messages.push({ to: mail.to, pre: raw.slice(0, at), post: raw.slice(at + placeholderB64.length), shared: true });
        else messages.push({ to: mail.to, pre: raw, post: '', shared: false });
      }
      tx(() => { const up = db.prepare("UPDATE sends SET message_id = ?, provider = ? WHERE id = ?"); chunk.forEach((s, i) => up.run(mails[i].messageId, SMTP.provider, s.id)); });
      let res;
      try { res = await sendWithShared(messages, batchTimeoutMs(messages.length)); }
      catch (e) {
        if (isDailyLimit(e)) { limited = true; refused = true; return true; }
        const reason = explainSmtpError(e);
        if (isFatal(e, reason)) { stop(reason); return true; }
        const tries = Math.max(...chunk.map((s) => attempts.get(s.id) || 0)) + 1;
        if (tries < 3) { chunk.forEach((s) => attempts.set(s.id, tries)); pending.push(...chunk); cooldownUntil = Date.now() + 2000 * tries; return false; }
        markFailed(cid, chunk, reason); return false;
      }
      const results = Array.isArray(res.results) ? res.results : [];
      let sent = 0, failed = 0; const requeue = []; let fatal = null;
      tx(() => {
        results.forEach((r, i) => {
          const s = chunk[i]; if (!s) return;
          if (r.ok) { db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime'), accepted = 1 WHERE id = ?").run(s.id); sent++; return; }
          if (isDailyLimit({ message: r.error })) { limited = true; refused = true; return; }      // 대기(queued)로 남겨 두었다가 다음 날 예약
          const n = (attempts.get(s.id) || 0) + 1; attempts.set(s.id, n);
          if (r.temp && n < 3) { requeue.push(s); return; }
          const reason = explainSmtpError({ message: r.error, responseCode: r.code || undefined, relay: r.stage || 'http' });
          db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id); failed++;
          if (isFatal({ relay: r.stage }, reason) && !fatal) fatal = reason;
        });
        if (sent || failed) db.prepare('UPDATE campaigns SET sent = sent + ?, failed = failed + ? WHERE id = ?').run(sent, failed, cid);
      });
      if (limited) return true;
      const unsent = chunk.slice(results.length);
      if (requeue.length || unsent.length) { pending.push(...requeue, ...unsent); if (requeue.length) cooldownUntil = Date.now() + 4000; }
      if (fatal) { stop(fatal); return true; }
      if (!results.length) { if (++stalls >= 4) { stop('중계 서버가 메일을 처리하지 못했습니다. 잠시 뒤 재시도 해주세요.'); return true; } cooldownUntil = Date.now() + 2000; } else stalls = 0;
      return false;
    }
    await Promise.all(Array.from({ length: lanes }, worker));
  } else {
    // 직접 접속: 동시에 여러 줄
    let next = 0;
    async function lane() {
      while (!aborted && !limited) {
        if (gmailRoom(SMTP) <= 0) { limited = true; return; }
        const s = queue[next++]; if (!s) return;
        const mail = buildMail(s);
        db.prepare("UPDATE sends SET message_id = ?, provider = ? WHERE id = ?").run(mail.messageId, SMTP.provider, s.id);
        try {
          for (let attempt = 1; ; attempt++) {
            try { await t.sendMail(mail); break; }
            catch (e) { if (attempt >= 3 || !isTemporary(e)) throw e; await sleep(2000 * attempt); }
          }
          db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime'), accepted = 1 WHERE id = ?").run(s.id);
          db.prepare('UPDATE campaigns SET sent = sent + 1 WHERE id = ?').run(cid);
        } catch (e) {
          if (isDailyLimit(e)) { limited = true; refused = true; return; }
          const reason = explainSmtpError(e);
          db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id);
          db.prepare('UPDATE campaigns SET failed = failed + 1 WHERE id = ?').run(cid);
          if (isFatal(e, reason)) { stop(reason); return; }
        }
        if (SMTP.interval > 0) await sleep(SMTP.interval);
      }
    }
    await Promise.all(Array.from({ length: Math.min(SMTP.concurrency, Math.max(1, queue.length)) }, lane));
  }
  if (limited && !aborted) deferRest();
  if (!aborted) finishCampaign(cid);
}

// ---------------------------------------------------------------------------
// 연결 테스트 · 테스트 발송
// ---------------------------------------------------------------------------
async function verifyProvider(name) {
  if (name === 'brevo') return P.brevoVerify();
  if (name === 'resend') return P.resendVerify();
  const t = getTransporter();
  try { await t.verify(); } catch (e) { throw new Error(explainSmtpError(e)); }
  return { ok: true };
}
// 현재 발송 경로의 연결 확인 (화면의 "발송 연결 테스트")
async function verifySmtp() {
  if (mailProvider() === 'api') {
    const c = P.providerConfig();
    if (c.dryRun) return { dryRun: true };
    const out = {};
    const errors = [];
    if (c.brevo.key) { try { out.brevo = await P.brevoVerify(); } catch (e) { errors.push(e.message); } }
    if (c.resend.key) { try { out.resend = await P.resendVerify(); } catch (e) { errors.push(e.message); } }
    if (!c.brevo.key && !c.resend.key) throw new Error('Brevo 또는 Resend API 키를 먼저 등록해 주세요.');
    if (errors.length && !Object.keys(out).length) throw new Error(errors.join(' / '));
    return { ...out, warnings: errors };
  }
  return verifyProvider(mailProvider());
}

async function sendTestMail({ to, subject, body, document, senderName, adMark, via, attachFile }) {
  const mc = mailConfig();
  const fake = { id: 0, email: to, company_name: '테스트업체', contact_name: '홍길동', industry: '테스트' };
  const camp = { subject: subject || '(제목 없음)', body: body || '', sender_name: senderName || mc.fromName, ad_mark: adMark ? 1 : 0, kind: 'test', attach_file: attachFile && document ? 1 : 0 };
  if (camp.attach_file) { const problem = attachProblem(document); if (problem) throw new Error(problem); }
  const c = buildContent(camp, fake, document || null, mc, { test: true });
  const provider = mailProvider();
  if (provider === 'api') {
    const q = P.quotaStatus();
    const pick = via && ['brevo', 'resend'].includes(via) ? via : (q.brevo.configured && q.brevo.remaining > 0 ? 'brevo' : (q.resend.configured ? 'resend' : 'brevo'));
    if (!q[pick].configured) throw new Error(`${P.label(pick)} API 키가 설정되지 않았습니다.`);
    const from = { name: camp.sender_name, email: mc.from, replyTo: mc.replyTo };
    const msg = { ...c, to, toName: '테스트', ref: 'wp-test' };
    let r;
    try { r = pick === 'brevo' ? await P.brevoSendBatch(from, [msg]) : await P.resendSendBatch(from, [msg]); }
    catch (e) {
      // 발송사를 지정하지 않은 테스트: Brevo가 계정 문제로 거절하면 실제 발송과 같은 규칙으로 Resend로 넘긴다
      if (!via && pick === 'brevo' && ['activation', 'auth', 'domain'].includes(e.kind) && q.resend.configured && q.resend.remaining > 0) {
        P.markUnavailable('brevo', e);
        r = await P.resendSendBatch(from, [msg]);
        return { provider: 'resend', id: r[0] && r[0].id, fallback: e.message };
      }
      throw e;
    }
    return { provider: pick, id: r[0] && r[0].id, attached: !!c.attachment };
  }
  const t = getTransporter();
  const SMTP = smtpConfig();
  try { await t.sendMail(withAttachment({ from: `"${camp.sender_name}" <${SMTP.from}>`, to, replyTo: mc.replyTo || undefined, subject: c.subject, html: c.html, text: c.text, headers: unsubHeaders(unsubLink(0, to), mc.replyTo || SMTP.from) }, c.attachment)); }
  catch (e) { throw new Error(explainSmtpError(e)); }
  return { provider, attached: !!c.attachment };
}

module.exports = {
  mailProvider, mailConfig, smtpConfig, mailStatus, smtpStatus, publicUrl,
  createCampaign, runCampaign, startScheduler, sendTestMail, verifySmtp, verifyProvider,
  applyTemplate, mailVars, buildContent, ensureDocLink, stripDocLink, readToken, docLink, unsubLink, lastRelay, explainSmtpError, attachProblem, ATTACH_MAX_BYTES,
  finishCampaign, quotaStatus: P.quotaStatus, gmailSentToday, gmailResumeTime, gmailRefusedRetryTime, scheduleCampaign, attachProblem, nextScheduleTime: P.nextScheduleTime,
};
