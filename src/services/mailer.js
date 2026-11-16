// 메일 발송 (nodemailer) — 하이웍스(smtps.hiworks.com) 또는 Gmail 중 MAIL_PROVIDER로 고른 계정 하나로 발신·수신한다
const nodemailer = require('nodemailer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { db, UPLOAD_DIR, blockedSets, isBlocked, normalizeEmail, getConfig } = require('../db');

// 사용할 메일 계정: MAIL_PROVIDER(hiworks | gmail)로 직접 고른다. 지정하지 않으면 Gmail 계정이 등록돼 있을 때 gmail, 아니면 hiworks.
// (예전 하이웍스 환경변수가 남아 있어도 의도하지 않게 하이웍스로 바뀌지 않도록, 자동으로 하이웍스를 고르지는 않는다)
function mailProvider() {
  const p = String(getConfig('MAIL_PROVIDER') || '').trim().toLowerCase();
  if (p === 'gmail' || p === 'hiworks') return p;
  return getConfig('GMAIL_USER') ? 'gmail' : 'hiworks';
}

// 메일 설정: 관리 > API 관리(DB) 우선, 없으면 환경변수
function smtpConfig() {
  const provider = mailProvider();
  const gmail = provider === 'gmail';
  const user = gmail ? getConfig('GMAIL_USER') : getConfig('SMTP_USER');
  // 보낸 사람 주소: 지정하지 않으면 로그인 계정 주소. (Gmail은 계정에 등록되지 않은 주소를 계정 주소로 바꿔 보낸다)
  const from = getConfig('MAIL_FROM') || user;
  return {
    provider,
    host: gmail ? 'smtp.gmail.com' : (getConfig('SMTP_HOST') || 'smtps.hiworks.com'),
    port: gmail ? 465 : Number(getConfig('SMTP_PORT') || 465),
    secure: gmail ? true : String(getConfig('SMTP_SECURE') || 'true') === 'true',
    user,
    // Gmail 앱 비밀번호는 "abcd efgh ijkl mnop"처럼 띄어 써도 되도록 공백 제거
    pass: gmail ? getConfig('GMAIL_APP_PASSWORD').replace(/\s+/g, '') : getConfig('SMTP_PASS'),
    fromName: getConfig('MAIL_FROM_NAME') || '위플랫폼',
    from,
    // 회신 받을 주소: 지정값 우선. Gmail은 발송 주소가 다르면 회신이 Gmail 받은편지함으로 오게 한다.
    // 하이웍스는 공식 주소(contact@)로 온 메일을 같은 계정에서 읽으므로 따로 지정하지 않으면 보낸 사람 주소로 회신받는다.
    replyTo: getConfig('MAIL_REPLY_TO') || (gmail && user && normalizeEmail(from) !== normalizeEmail(user) ? user : ''),
    // 발송 간격(ms, 동시 발송 한 줄마다)과 동시 발송 수. 예전 기본값 1500은 느려서 새 기본값으로 취급한다
    interval: (() => { const v = String(getConfig('MAIL_SEND_INTERVAL_MS')).trim(); return v === '' || v === '1500' || isNaN(Number(v)) ? 200 : Math.max(0, Number(v)); })(),
    // 하이웍스는 계정당 동시 접속 허용 수가 작을 수 있어 기본을 낮춘다. 예전 기본값 5는 새 기본값으로 취급한다.
    concurrency: (() => { const v = Number(getConfig('MAIL_CONCURRENCY')); return Math.min(10, Math.max(1, Number.isFinite(v) && v > 0 && v !== 5 ? Math.floor(v) : (gmail ? 8 : 2))); })(),
    // 중계 서버(Cloudflare Worker) — 설정되어 있으면 SMTP에 직접 접속하지 않고 HTTPS로 넘긴다
    relayUrl: getConfig('MAIL_RELAY_URL').replace(/\/+$/, ''),
    relaySecret: getConfig('MAIL_RELAY_SECRET'),
  };
}

const RELAY_CONNECT_RETRIES = 8;
// 마지막 중계 서버 호출의 소요 시간 (진단용: /healthz에 표시). 접속·로그인·발송 단계별 시간은 Worker가 알려준다.
let lastRelayCall = null;
const lastRelay = () => lastRelayCall;

// 메일을 raw MIME으로만 만들어 주는 nodemailer 빌더 (실제 전송 없음)
const mimeBuilder = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });

// 중계 서버 경유 발송: nodemailer transporter와 같은 모양(sendMail / verify / close)
function relaySender(SMTP) {
  const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  // 연결 단계 실패(Worker가 서울 밖에서 실행된 경우)는 아무것도 전송되지 않은 상태이므로 안전하게 재시도
  async function call(pathname, extraHeaders, body) {
    let lastErr;
    const t0 = Date.now();
    const note = (attempt, ok, data, err) => {
      lastRelayCall = { at: new Date().toISOString(), route: pathname, attempts: attempt, ms: Date.now() - t0, ok, timing: (data && data.timing) || null, error: err ? String(err.message || err).slice(0, 160) : '' };
    };
    for (let attempt = 1; attempt <= RELAY_CONNECT_RETRIES; attempt++) {
      try { const data = await callOnce(pathname, extraHeaders, body); note(attempt, true, data); return data; }
      catch (e) { lastErr = e; if (e.relay !== 'connect') { note(attempt, false, null, e); throw e; } await new Promise((r) => setTimeout(r, 300)); }
    }
    note(RELAY_CONNECT_RETRIES, false, null, lastErr);
    throw lastErr;
  }
  async function callOnce(pathname, extraHeaders, body) {
    let res;
    try {
      res = await fetch(SMTP.relayUrl + pathname, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + SMTP.relaySecret,
          'X-Smtp-Host': SMTP.host, 'X-Smtp-Port': String(SMTP.port),
          'X-Smtp-User': b64(SMTP.user), 'X-Smtp-Pass': b64(SMTP.pass),
          ...extraHeaders,
        },
        body,
        signal: AbortSignal.timeout(180000),
      });
    } catch (e) {
      const err = new Error('중계 서버에 연결하지 못했습니다: ' + ((e.cause && e.cause.message) || e.message));
      err.relay = 'unreachable';
      throw err;
    }
    let data = {};
    try { data = await res.json(); } catch { /* JSON이 아닌 응답 */ }
    if (res.ok && data.ok) return data;
    const err = new Error(data.error || `중계 서버 오류 (HTTP ${res.status})`);
    err.relay = res.status === 401 ? 'secret' : (data.stage || 'http');
    err.responseCode = data.code || undefined;
    throw err;
  }
  return {
    verify: () => call('/verify', {}, undefined),
    async sendMail(mail) {
      const info = await mimeBuilder.sendMail(mail);
      // SMTP DATA 규칙: 모든 줄바꿈은 CRLF(7bit 본문에 LF만 남는 경우가 있어 통일),
      // 줄 맨 앞의 "."은 ".."으로 (dot-stuffing), 끝은 CRLF
      let raw = info.message.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
      if (!raw.endsWith('\r\n')) raw += '\r\n';
      return call('/send', {
        'Content-Type': 'application/octet-stream',
        'X-Mail-From': info.envelope.from,
        'X-Rcpt-To': info.envelope.to.join(','),
      }, Buffer.from(raw, 'latin1'));
    },
    // 여러 통을 한 번의 접속·로그인으로 보낸다. messages = [{to, pre, post, shared}], shared = 공통 첨부(base64 텍스트) 바이트
    async sendBatch(from, messages, shared) {
      const meta = Buffer.from(JSON.stringify({ messages }), 'utf8');
      const head = Buffer.alloc(4);
      head.writeUInt32BE(meta.length);
      return call('/sendbatch', { 'Content-Type': 'application/octet-stream', 'X-Mail-From': from },
        Buffer.concat([head, meta, shared || Buffer.alloc(0)]));
    },
    close() {},
  };
}

// 첨부는 모든 수신자에게 같으므로 한 번만 base64로 만들어 두고(76자 줄바꿈), 메일마다 새로 인코딩하지 않는다.
const ATTACH_PLACEHOLDER = Buffer.from('WEPLATFORM-ATTACHMENT-PLACEHOLDER');
const ATTACH_MARKER = ATTACH_PLACEHOLDER.toString('base64');
function foldedBase64(buf) {
  const b64 = buf.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return Buffer.from(lines.join('\r\n'), 'latin1');
}

// 메일 하나를 {pre, post}로 만든다. 첨부가 있으면 자리표시자 위치에서 앞뒤로 나누어, 가운데에 공통 첨부를 끼워 넣게 한다.
// (모든 줄바꿈은 CRLF, 줄 맨 앞의 "."은 ".."으로 — SMTP DATA 규칙)
async function buildParts(mail, attachmentName) {
  const withAttachment = !!attachmentName;
  const info = await mimeBuilder.sendMail(withAttachment
    ? { ...mail, attachments: [{ filename: attachmentName, content: ATTACH_PLACEHOLDER }] }
    : { ...mail, attachments: [] });
  let raw = info.message.toString('latin1').replace(/\r?\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..');
  if (!withAttachment) {
    if (!raw.endsWith('\r\n')) raw += '\r\n';
    return { pre: raw, post: '', shared: false };
  }
  const at = raw.indexOf(ATTACH_MARKER);
  if (at < 0) throw new Error('메일 첨부 위치를 찾지 못했습니다.');
  return { pre: raw.slice(0, at), post: raw.slice(at + ATTACH_MARKER.length), shared: true };
}

let transporter = null;
let transporterKey = '';
function getTransporter() {
  const SMTP = smtpConfig();
  if (!SMTP.user || !SMTP.pass) throw new Error(SMTP.provider === 'hiworks' ? '하이웍스 계정이 설정되지 않았습니다. 관리 > API 관리에서 하이웍스 로그인 아이디와 비밀번호를 등록해 주세요.' : 'Gmail 계정이 설정되지 않았습니다. 관리 > API 관리에서 Gmail 계정과 앱 비밀번호를 등록해 주세요.');
  if (SMTP.relayUrl) {
    if (!SMTP.relaySecret) throw new Error('중계 서버 주소는 있지만 중계 비밀키(MAIL_RELAY_SECRET)가 없습니다. 관리 > API 관리에서 등록해 주세요.');
    return relaySender(SMTP);
  }
  const key = JSON.stringify([SMTP.host, SMTP.port, SMTP.secure, SMTP.user, SMTP.pass, SMTP.concurrency]);
  if (!transporter || key !== transporterKey) {
    if (transporter) { try { transporter.close(); } catch { /* noop */ } }
    transporterKey = key;
    transporter = nodemailer.createTransport({
      host: SMTP.host, port: SMTP.port, secure: SMTP.secure,
      auth: { user: SMTP.user, pass: SMTP.pass },
      pool: true, maxConnections: SMTP.concurrency, maxMessages: 50,
      connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000,
    });
  }
  return transporter;
}

function smtpStatus() {
  const SMTP = smtpConfig();
  return {
    provider: SMTP.provider, replyTo: SMTP.replyTo,
    host: SMTP.host, port: SMTP.port, secure: SMTP.secure, user: SMTP.user, from: SMTP.from, interval: SMTP.interval, concurrency: SMTP.concurrency,
    configured: !!(SMTP.user && SMTP.pass),
    mode: SMTP.relayUrl ? 'relay' : 'direct', relayUrl: SMTP.relayUrl,
  };
}

// SMTP 오류를 담당자가 조치할 수 있는 문구로 변환
function explainSmtpError(e) {
  const msg = String((e && e.message) || e);
  const code = e && (e.responseCode || e.code);
  const viaRelay = !!(e && e.relay);
  if (e && e.relay === 'unreachable') {
    return msg + ' — 관리 > API 관리의 중계 서버 주소(MAIL_RELAY_URL)가 Cloudflare에 배포된 주소와 같은지 확인해 주세요.';
  }
  if (e && e.relay === 'secret') {
    return '중계 서버 인증 실패: 사이트의 중계 비밀키(MAIL_RELAY_SECRET)가 Cloudflare Worker에 등록한 RELAY_SECRET과 다릅니다.';
  }
  if (mailProvider() === 'hiworks' && /535|authentication failed|Access denied|Invalid login/i.test(msg)) {
    return '인증 실패(535): 서버 연결은 정상이지만 하이웍스가 아이디/비밀번호를 거부했습니다. '
      + '① 로그인 아이디가 하이웍스 계정 전체 주소(예: hun1878@weplatform.kr)인지 ② 하이웍스 메일 > 환경설정 > POP3/SMTP 설정이 "사용"인지 '
      + '③ 메일 전용(자동발송) 비밀번호를 만든 계정이면 로그인 비밀번호 대신 그 전용 비밀번호를 입력했는지 ④ 하이웍스에 허용 IP·허용 국가 제한이 있다면 접속 위치(중계 서버는 서울)가 허용되는지 확인해 주세요. '
      + '(서버 응답: ' + msg.replace(/s+/g, ' ').slice(0, 160) + ')';
  }
  if (/534|535|Username and Password not accepted|BadCredentials|Invalid login|authentication failed|Application-specific password/i.test(msg)) {
    return '인증 실패(535): Gmail이 계정/비밀번호를 거부했습니다. ① Gmail 계정 주소가 정확한지 ② 비밀번호 칸에 일반 비밀번호가 아니라 16자리 "앱 비밀번호"를 넣었는지 '
      + '③ 그 Google 계정의 2단계 인증이 켜져 있는지 확인해 주세요. (서버 응답: ' + msg.replace(/\s+/g, ' ').slice(0, 160) + ')';
  }
  if (e && e.relay === 'connect') {
    return mailProvider() === 'hiworks'
      ? '중계 서버가 하이웍스(smtps.hiworks.com:465)에 연결하지 못했습니다: ' + msg.slice(0, 160) + ' — 하이웍스는 해외 IP 접속을 받지 않아 중계 Worker가 서울 리전에서 실행돼야 합니다. relay/wrangler.toml의 [placement] 설정이 배포돼 있는지 확인해 주세요.'
      : '중계 서버가 Gmail 발송 서버(smtp.gmail.com:465)에 연결하지 못했습니다: ' + msg.slice(0, 160);
  }
  if (e && e.relay === 'request') {
    return '중계 서버가 요청을 거부했습니다: ' + msg.slice(0, 200) + ' (relay 폴더의 Worker가 최신 버전으로 배포되어 있는지 확인해 주세요)';
  }
  if (viaRelay) return '발송 실패 (' + e.relay + (code ? ' ' + code : '') + '): ' + msg.slice(0, 300);
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || /timed? ?out|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    if (process.env.RENDER) {
      return '서버 연결 실패(시간 초과): Render 무료 플랜은 외부 메일 발송 포트(25·465·587)를 차단해 메일 서버에 직접 접속할 수 없습니다. '
        + '관리 > API 관리에 중계 서버(Cloudflare Worker) 주소와 비밀키를 등록해 주세요. 계정·비밀번호 문제가 아닙니다. (' + msg.slice(0, 80) + ')';
    }
    return (mailProvider() === 'hiworks' ? '하이웍스 발송 서버(smtps.hiworks.com:465)' : 'Gmail 발송 서버(smtp.gmail.com:465)') + ' 연결 실패: ' + msg.slice(0, 120);
  }
  return msg;
}

async function verifySmtp() {
  const t = getTransporter();
  try { await t.verify(); }
  catch (e) { throw new Error(explainSmtpError(e)); }
  return true;
}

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
function mailVars({ company, contact, industry, sender }) {
  return {
    '업체명': company || '담당자', '회사명': company || '담당자', '브랜드명': company || '귀사',
    '담당자명': contact || '담당자', '담당자': contact || '담당자',
    '업종': industry || '', '발송자': sender || '',
  };
}

function bodyToHtml(body, vars) {
  const t = applyTemplate(body, vars);
  // 이미 HTML이면 그대로, 아니면 줄바꿈 -> <br>
  if (/<\/?[a-z][\s\S]*>/i.test(t)) return t;
  return `<div style="font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;font-size:14px;line-height:1.7;color:#222;white-space:pre-wrap">${escapeHtml(t)}</div>`;
}

// 캠페인 생성: recipients = [{email, name, company_id, industry}]
function createCampaign({ kind, industry, document, senderName, senderEmail, subject, body, recipients, excludeAdvertisers }) {
  const sets = blockedSets();
  const advDomains = new Set();
  const advNames = new Set();
  const advEmails = new Set();
  if (excludeAdvertisers) {
    for (const a of db.prepare('SELECT name, website, email FROM advertisers').all()) {
      if (a.name) advNames.add(a.name.replace(/\s+/g, '').toLowerCase());
      const d = require('../db').normalizeDomain(a.website);
      if (d) advDomains.add(d);
      for (const e of require('../db').splitEmails(a.email)) advEmails.add(e);
    }
  }
  const seen = new Set();
  const insertCampaign = db.prepare(`INSERT INTO campaigns(kind, industry, document_id, document_title, sender_name, sender_email, subject, body, total, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')`);
  const insertSend = db.prepare(`INSERT INTO sends(campaign_id, company_id, company_name, email, industry, status, error, contact_name)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  // 수신자가 수천 명이어도 한 번에 저장한다 (건건이 저장하면 느린 디스크에서 요청이 멈춘 것처럼 보인다)
  db.exec('BEGIN');
  try {
  const r = insertCampaign.run(kind, industry || '', document ? document.id : null, document ? document.title : '', senderName || '', senderEmail || '', subject, body || '', 0);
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
    if (reason) {
      insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'skipped', `제외: ${reason}`, rc.contact_name || '');
      skipped++;
    } else {
      insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'queued', '', rc.contact_name || '');
      total++;
    }
  }
  db.prepare('UPDATE campaigns SET total = ?, skipped = ? WHERE id = ?').run(total, skipped, cid);
  db.exec('COMMIT');
  return { id: cid, total, skipped };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 이미 끝남 */ }
    throw e;
  }
}

const running = new Set();
// 발송은 요청과 별개로 돌아가므로, 어떤 오류가 나도 서버가 멈추지 않게 여기서 모두 받는다
async function runCampaign(cid) {
  if (running.has(cid)) return;
  running.add(cid);
  try { await runCampaignInner(cid); }
  catch (e) {
    console.error('[mailer] 발송 중 예기치 못한 오류:', e);
    try { db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(('발송 중 오류: ' + ((e && e.message) || e)).slice(0, 500), cid); } catch { /* noop */ }
  } finally { running.delete(cid); }
}
async function runCampaignInner(cid) {
  const camp = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(cid);
  if (!camp) { running.delete(cid); return; }
  let doc = null;
  if (camp.document_id) doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(camp.document_id);
  db.prepare("UPDATE campaigns SET status = 'sending' WHERE id = ?").run(cid);
  const SMTP = smtpConfig();
  let t;
  try { t = getTransporter(); }
  catch (e) {
    db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(e.message, cid);
    running.delete(cid); return;
  }
  const queue = db.prepare("SELECT * FROM sends WHERE campaign_id = ? AND status = 'queued' ORDER BY id").all(cid);
  const fromName = camp.sender_name || SMTP.fromName;
  const replyTo = (camp.sender_email && camp.sender_email !== SMTP.from ? camp.sender_email : SMTP.replyTo) || undefined;
  // 첨부 파일은 한 번만 읽어 모든 수신자에게 재사용한다 (메일마다 디스크에서 다시 읽지 않음)
  let attachments = [];
  let sharedAttachment = null;          // 중계 서버로 한꺼번에 보낼 때: base64로 한 번만 만든 공통 첨부
  const batched = !!SMTP.relayUrl && typeof t.sendBatch === 'function';
  if (doc) {
    try {
      const content = fs.readFileSync(path.join(UPLOAD_DIR, doc.stored));
      if (batched) sharedAttachment = foldedBase64(content); else attachments = [{ filename: doc.filename, content }];
    } catch (e) {
      db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run('첨부 자료 파일을 읽지 못했습니다: ' + e.message, cid);
      running.delete(cid); return;
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 일시적인 거절(4xx: "잠시 후 다시 시도")은 아무것도 전달되지 않은 상태이므로 간격을 두고 다시 시도한다
  const isTemporary = (e) => { const c = Number(e && e.responseCode); return c >= 400 && c < 500; };
  const sendWithRetry = async (mail) => {
    for (let attempt = 1; ; attempt++) {
      try { return await t.sendMail(mail); }
      catch (e) { if (attempt >= 3 || !isTemporary(e)) throw e; await sleep(2000 * attempt); }
    }
  };

  let aborted = false;
  const tx = (fn) => {
    db.exec('BEGIN');
    try { fn(); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch { /* 이미 끝남 */ } throw e; }
  };
  // 회신(In-Reply-To)과 맞춰 볼 수 있도록 Message-ID를 직접 정해 둔다 (기록은 호출한 쪽에서)
  const buildMail = (s) => {
    const vars = mailVars({ company: s.company_name, contact: s.contact_name, industry: s.industry, sender: fromName });
    const messageId = `<wp.${s.id}.${crypto.randomBytes(6).toString('hex')}@${String(SMTP.from).split('@')[1] || 'weplatform.kr'}>`;
    return {
      messageId,
      from: `"${fromName}" <${SMTP.from}>`,
      to: s.email,
      replyTo,
      subject: applyTemplate(camp.subject, vars),
      html: bodyToHtml(camp.body, vars),
      text: applyTemplate(camp.body, vars).replace(/<[^>]+>/g, ''),
      attachments,
    };
  };
  const stopCampaign = (reason) => {
    if (!aborted) db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(String(reason).slice(0, 500), cid);
    aborted = true;
  };
  // 인증 실패·중계 서버 장애는 모든 수신자에게 동일하게 실패하므로 캠페인을 중단하고 남은 건은 대기 상태로 둔다
  const isFatal = (e, reason) => /인증 실패\(535\)/.test(reason) || (e && ['unreachable', 'secret', 'connect'].includes(e.relay));

  // ---- 중계 서버 경유: 한 번의 접속·로그인으로 여러 통을 묶어서 보낸다 ----
  // 메일마다 접속·로그인하면 통당 1~2초가 걸리므로, 묶음(기본 20통)마다 한 번만 접속하고 첨부는 묶음당 한 번만 올린다.
  async function runBatched() {
    const pending = queue.slice();
    const attempts = new Map();
    const maxChunk = sharedAttachment && sharedAttachment.length > 2 * 1024 * 1024 ? 8 : 20;
    // 처음부터 동시 접속 수만큼 나눠 담되(적게 보낼 때도 모든 줄이 일하도록), 한 묶음은 maxChunk를 넘지 않게
    // 큰 첨부는 접속마다 한 번씩 올라가므로, 동시에 올라가는 양이 약 40MB를 넘지 않도록 접속 수를 줄인다 (무료 서버의 메모리 보호)
    const lanes = Math.max(1, Math.min(SMTP.concurrency, sharedAttachment ? Math.floor(40 * 1048576 / sharedAttachment.length) : SMTP.concurrency));
    const chunkSize = Math.max(1, Math.min(maxChunk, Math.ceil(queue.length / lanes)));
    let cooldownUntil = 0;
    let stalls = 0;
    async function worker() {
      while (!aborted) {
        if (cooldownUntil > Date.now()) await sleep(cooldownUntil - Date.now());
        if (!pending.length) return;
        const chunk = pending.splice(0, chunkSize);
        let messages;
        try {
          const mails = chunk.map(buildMail);
          messages = [];
          for (const mail of mails) {
            const parts = await buildParts(mail, doc ? doc.filename : '');
            messages.push({ to: mail.to, ...parts });
          }
          tx(() => { const up = db.prepare('UPDATE sends SET message_id = ? WHERE id = ?'); chunk.forEach((s, i) => { try { up.run(mails[i].messageId, s.id); } catch { /* 컬럼이 없는 예전 DB */ } }); });
        } catch (e) {
          // 메일을 만들지 못한 경우(데이터 문제): 이 묶음만 실패로 두고 계속한다
          tx(() => { for (const s of chunk) db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(('메일 생성 실패: ' + e.message).slice(0, 500), s.id); db.prepare('UPDATE campaigns SET failed = failed + ? WHERE id = ?').run(chunk.length, cid); });
          continue;
        }
        let res;
        try { res = await t.sendBatch(SMTP.from, messages, sharedAttachment); }
        catch (e) {
          let reason = explainSmtpError(e);
          if (e && e.relay === 'http' && /not found|HTTP 404/i.test(e.message)) {
            stopCampaign('중계 서버(Cloudflare Worker)가 묶음 발송을 지원하지 않는 예전 버전입니다. relay 폴더에서 npx wrangler deploy 로 다시 배포해 주세요.');
            return;
          }
          if (isFatal(e, reason)) { stopCampaign(reason); return; }      // 이 묶음은 대기 상태로 남는다
          // 그 밖의 오류(일시적인 접속·응답 문제): 잠시 뒤 두 번까지 다시 보내고, 그래도 안 되면 실패로 기록
          const tries = Math.max(...chunk.map((s) => attempts.get(s.id) || 0)) + 1;
          if (tries < 3) { chunk.forEach((s) => attempts.set(s.id, tries)); pending.push(...chunk); cooldownUntil = Date.now() + 2000 * tries; continue; }
          tx(() => { for (const s of chunk) db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id); db.prepare('UPDATE campaigns SET failed = failed + ? WHERE id = ?').run(chunk.length, cid); });
          continue;
        }
        const results = Array.isArray(res.results) ? res.results : [];
        let sent = 0, failed = 0, requeue = [], fatal = null;
        tx(() => {
          results.forEach((r, i) => {
            const s = chunk[i];
            if (!s) return;
            if (r.ok) {
              db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime') WHERE id = ?").run(s.id);
              sent++;
              return;
            }
            const n = (attempts.get(s.id) || 0) + 1;
            attempts.set(s.id, n);
            if (r.temp && n < 3) { requeue.push(s); return; }      // 일시 거절(4xx)은 간격을 두고 다시 시도
            const reason = explainSmtpError({ message: r.error, responseCode: r.code || undefined, relay: r.stage || 'http' })
              + (r.ambiguous ? ' (전달 여부를 확인하지 못해 중복 발송을 막으려고 자동 재시도하지 않았습니다. 받는 쪽에 도착했는지 확인 후 필요하면 재발송하세요.)' : '');
            db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id);
            failed++;
            if (isFatal({ relay: r.stage }, reason) && !fatal) fatal = reason;
          });
          if (sent || failed) db.prepare('UPDATE campaigns SET sent = sent + ?, failed = failed + ? WHERE id = ?').run(sent, failed, cid);
        });
        const unsent = chunk.slice(results.length);              // 접속이 중간에 멈춰 보내지 못한 나머지
        if (requeue.length || unsent.length) {
          pending.push(...requeue, ...unsent);
          if (requeue.length) cooldownUntil = Date.now() + 4000;  // 일시 거절이면 속도를 늦춘다
        }
        if (fatal) { stopCampaign(fatal); return; }
        // 한 통도 처리되지 못하고 같은 일이 되풀이되면 무한 반복하지 않도록 멈춘다
        if (!results.length) { if (++stalls >= 4) { stopCampaign('중계 서버가 메일을 처리하지 못했습니다. 잠시 뒤 재시도 해주세요.'); return; } cooldownUntil = Date.now() + 2000; } else stalls = 0;
      }
    }
    await Promise.all(Array.from({ length: Math.min(lanes, Math.max(1, pending.length)) }, worker));
  }

  // ---- 직접 접속(중계 서버 없음): 동시에 여러 통을 보낸다. 한 줄은 앞사람이 끝나야 다음 사람으로 넘어간다. ----
  let next = 0;
  async function lane() {
    while (!aborted) {
      const s = queue[next++];
      if (!s) return;
      const mail = buildMail(s);
      const messageId = mail.messageId;
      try { db.prepare('UPDATE sends SET message_id = ? WHERE id = ?').run(messageId, s.id); } catch { /* 컬럼이 없는 예전 DB */ }
      try {
        await sendWithRetry(mail);
        db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime') WHERE id = ?").run(s.id);
        db.prepare('UPDATE campaigns SET sent = sent + 1 WHERE id = ?').run(cid);
      } catch (e) {
        const reason = explainSmtpError(e);
        db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id);
        db.prepare('UPDATE campaigns SET failed = failed + 1 WHERE id = ?').run(cid);
        if (isFatal(e, reason)) { stopCampaign(reason); return; }
      }
      if (SMTP.interval > 0) await sleep(SMTP.interval);
    }
  }
  try {
    if (batched) await runBatched();
    else await Promise.all(Array.from({ length: Math.min(SMTP.concurrency, queue.length) }, lane));
  } catch (e) {
    stopCampaign('발송 중 오류: ' + ((e && e.message) || e));
  }
  if (!aborted) db.prepare("UPDATE campaigns SET status = 'done', finished_at = datetime('now','localtime') WHERE id = ?").run(cid);
  running.delete(cid);
}

async function sendTestMail({ to, subject, body, document, senderName }) {
  const t = getTransporter();
  const SMTP = smtpConfig();
  const vars = mailVars({ company: '테스트업체', contact: '홍길동', industry: '테스트', sender: senderName || SMTP.fromName });
  try { await sendTestMailInner(t, SMTP, vars, { to, subject, body, document, senderName }); }
  catch (e) { throw new Error(explainSmtpError(e)); }
}
async function sendTestMailInner(t, SMTP, vars, { to, subject, body, document, senderName }) {
  await t.sendMail({
    from: `"${senderName || SMTP.fromName}" <${SMTP.from}>`,
    to,
    replyTo: SMTP.replyTo || undefined,
    subject: '[테스트] ' + applyTemplate(subject, vars),
    html: bodyToHtml(body, vars),
    attachments: document ? [{ filename: document.filename, path: path.join(UPLOAD_DIR, document.stored) }] : [],
  });
}

module.exports = { lastRelay, smtpStatus, verifySmtp, createCampaign, runCampaign, sendTestMail, smtpConfig, explainSmtpError, mailProvider, applyTemplate, mailVars };
