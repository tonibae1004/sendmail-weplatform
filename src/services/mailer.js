// hiworks SMTP 발송 (nodemailer)
const nodemailer = require('nodemailer');
const path = require('path');
const { db, UPLOAD_DIR, blockedSets, isBlocked, normalizeEmail, getConfig } = require('../db');

// SMTP 설정: 관리 > API 관리(DB) 우선, 없으면 환경변수
function smtpConfig() {
  const user = getConfig('SMTP_USER');
  return {
    host: getConfig('SMTP_HOST') || 'smtps.hiworks.com',
    port: Number(getConfig('SMTP_PORT') || 465),
    secure: String(getConfig('SMTP_SECURE') || 'true') === 'true',
    user,
    pass: getConfig('SMTP_PASS'),
    fromName: getConfig('MAIL_FROM_NAME') || '위플랫폼',
    from: getConfig('MAIL_FROM') || user,
    interval: Number(getConfig('MAIL_SEND_INTERVAL_MS') || 1500),
    // 중계 서버(Cloudflare Worker) — 설정되어 있으면 SMTP에 직접 접속하지 않고 HTTPS로 넘긴다
    relayUrl: getConfig('MAIL_RELAY_URL').replace(/\/+$/, ''),
    relaySecret: getConfig('MAIL_RELAY_SECRET'),
  };
}

const RELAY_CONNECT_RETRIES = 8;

// 메일을 raw MIME으로만 만들어 주는 nodemailer 빌더 (실제 전송 없음)
const mimeBuilder = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });

// 중계 서버 경유 발송: nodemailer transporter와 같은 모양(sendMail / verify / close)
function relaySender(SMTP) {
  const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
  // 연결 단계 실패(Worker가 서울 밖에서 실행된 경우)는 아무것도 전송되지 않은 상태이므로 안전하게 재시도
  async function call(pathname, extraHeaders, body) {
    let lastErr;
    for (let attempt = 1; attempt <= RELAY_CONNECT_RETRIES; attempt++) {
      try { return await callOnce(pathname, extraHeaders, body); }
      catch (e) { lastErr = e; if (e.relay !== 'connect') throw e; await new Promise((r) => setTimeout(r, 300)); }
    }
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
    close() {},
  };
}

let transporter = null;
let transporterKey = '';
function getTransporter() {
  const SMTP = smtpConfig();
  if (!SMTP.user || !SMTP.pass) throw new Error('SMTP 계정이 설정되지 않았습니다. 관리 > API 관리에서 SMTP 계정/비밀번호를 등록해 주세요.');
  if (SMTP.relayUrl) {
    if (!SMTP.relaySecret) throw new Error('중계 서버 주소는 있지만 중계 비밀키(MAIL_RELAY_SECRET)가 없습니다. 관리 > API 관리에서 등록해 주세요.');
    return relaySender(SMTP);
  }
  const key = JSON.stringify([SMTP.host, SMTP.port, SMTP.secure, SMTP.user, SMTP.pass]);
  if (!transporter || key !== transporterKey) {
    if (transporter) { try { transporter.close(); } catch { /* noop */ } }
    transporterKey = key;
    transporter = nodemailer.createTransport({
      host: SMTP.host, port: SMTP.port, secure: SMTP.secure,
      auth: { user: SMTP.user, pass: SMTP.pass },
      pool: true, maxConnections: 1, maxMessages: 50,
      connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000,
    });
  }
  return transporter;
}

function smtpStatus() {
  const SMTP = smtpConfig();
  return {
    host: SMTP.host, port: SMTP.port, secure: SMTP.secure, user: SMTP.user, from: SMTP.from, interval: SMTP.interval,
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
  if (/535|authentication failed|Access denied|Invalid login/i.test(msg)) {
    return '인증 실패(535): 서버 연결은 정상이지만 hiworks가 아이디/비밀번호를 거부했습니다. '
      + '① 하이웍스 메일 > 환경설정 > 기본 설정 > POP3/SMTP 설정이 "사용"인지 '
      + (viaRelay ? '② 허용 국가 설정이 있다면 대한민국이 포함되는지 (중계 서버는 서울 리전에서 접속합니다) '
        : '② 허용 국가 설정에 싱가포르(Render 서버 위치)가 포함되는지 ')
      + '③ 메일 전용 비밀번호를 만든 계정이면 로그인 비밀번호 대신 전용 비밀번호를 입력했는지 확인해 주세요. (서버 응답: ' + msg.replace(/\s+/g, ' ').slice(0, 160) + ')';
  }
  if (e && e.relay === 'connect') {
    return '중계 서버가 하이웍스에 연결하지 못했습니다: ' + msg.slice(0, 160)
      + ' — 하이웍스는 해외 IP 접속을 받지 않습니다. relay/wrangler.toml의 서울 리전 실행 설정([placement])이 배포되어 있는지 확인해 주세요.';
  }
  if (viaRelay) return '발송 실패 (' + e.relay + (code ? ' ' + code : '') + '): ' + msg.slice(0, 300);
  if (code === 'ETIMEDOUT' || code === 'ECONNECTION' || /timed? ?out|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    if (process.env.RENDER) {
      return '서버 연결 실패(시간 초과): Render 무료 플랜은 외부 메일 발송 포트(25·465·587)를 차단합니다. 하이웍스는 이 세 포트로만 메일을 받으므로 '
        + '직접 접속으로는 발송할 수 없습니다. 관리 > API 관리에 중계 서버(Cloudflare Worker) 주소와 비밀키를 등록하거나, Render를 유료(Starter)로 올려 주세요. 계정·비밀번호 문제가 아닙니다. (' + msg.slice(0, 80) + ')';
    }
    return '서버 연결 실패: 호스트/포트(smtps.hiworks.com, 465, SSL 사용)를 확인해 주세요. (' + msg.slice(0, 120) + ')';
  }
  if (/wrong version number|SSL|TLS/i.test(msg)) {
    return 'SSL/TLS 설정 불일치: 465 포트는 SSL/TLS 사용을 true, 587 포트는 false로 맞춰 주세요. (' + msg.slice(0, 120) + ')';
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

function applyTemplate(text, vars) {
  return String(text || '').replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ''));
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
  const insertSend = db.prepare(`INSERT INTO sends(campaign_id, company_id, company_name, email, industry, status, error)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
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
      insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'skipped', `제외: ${reason}`);
      skipped++;
    } else {
      insertSend.run(cid, rc.company_id || null, rc.name || '', email, rc.industry || industry || '', 'queued', '');
      total++;
    }
  }
  db.prepare('UPDATE campaigns SET total = ?, skipped = ? WHERE id = ?').run(total, skipped, cid);
  return { id: cid, total, skipped };
}

const running = new Set();
async function runCampaign(cid) {
  if (running.has(cid)) return;
  running.add(cid);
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
  const replyTo = camp.sender_email && camp.sender_email !== SMTP.from ? camp.sender_email : undefined;
  for (const s of queue) {
    const vars = { '업체명': s.company_name || '담당자', '회사명': s.company_name || '담당자', '업종': s.industry || '', '발송자': fromName };
    const mail = {
      from: `"${fromName}" <${SMTP.from}>`,
      to: s.email,
      replyTo,
      subject: applyTemplate(camp.subject, vars),
      html: bodyToHtml(camp.body, vars),
      text: applyTemplate(camp.body, vars).replace(/<[^>]+>/g, ''),
      attachments: doc ? [{ filename: doc.filename, path: path.join(UPLOAD_DIR, doc.stored) }] : [],
    };
    try {
      await t.sendMail(mail);
      db.prepare("UPDATE sends SET status = 'sent', sent_at = datetime('now','localtime') WHERE id = ?").run(s.id);
      db.prepare('UPDATE campaigns SET sent = sent + 1 WHERE id = ?').run(cid);
    } catch (e) {
      const reason = explainSmtpError(e);
      db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 500), s.id);
      db.prepare('UPDATE campaigns SET failed = failed + 1 WHERE id = ?').run(cid);
      // 인증 실패·중계 서버 장애는 모든 수신자에게 동일하게 실패하므로 캠페인을 중단하고 남은 건은 대기 상태로 둠
      if (/인증 실패\(535\)/.test(reason) || (e && ['unreachable', 'secret', 'connect'].includes(e.relay))) {
        db.prepare("UPDATE campaigns SET status = 'error', error = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(reason.slice(0, 500), cid);
        running.delete(cid);
        return;
      }
    }
    await new Promise(r => setTimeout(r, SMTP.interval));
  }
  db.prepare("UPDATE campaigns SET status = 'done', finished_at = datetime('now','localtime') WHERE id = ?").run(cid);
  running.delete(cid);
}

async function sendTestMail({ to, subject, body, document, senderName }) {
  const t = getTransporter();
  const SMTP = smtpConfig();
  const vars = { '업체명': '테스트업체', '회사명': '테스트업체', '업종': '테스트', '발송자': senderName || SMTP.fromName };
  try { await sendTestMailInner(t, SMTP, vars, { to, subject, body, document, senderName }); }
  catch (e) { throw new Error(explainSmtpError(e)); }
}
async function sendTestMailInner(t, SMTP, vars, { to, subject, body, document, senderName }) {
  await t.sendMail({
    from: `"${senderName || SMTP.fromName}" <${SMTP.from}>`,
    to,
    subject: '[테스트] ' + applyTemplate(subject, vars),
    html: bodyToHtml(body, vars),
    attachments: document ? [{ filename: document.filename, path: path.join(UPLOAD_DIR, document.stored) }] : [],
  });
}

module.exports = { smtpStatus, verifySmtp, createCampaign, runCampaign, sendTestMail, smtpConfig, explainSmtpError };
