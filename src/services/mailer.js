// hiworks SMTP 발송 (nodemailer)
const nodemailer = require('nodemailer');
const path = require('path');
const { db, UPLOAD_DIR, blockedSets, isBlocked, normalizeEmail } = require('../db');

const SMTP = {
  host: process.env.SMTP_HOST || 'smtps.hiworks.com',
  port: Number(process.env.SMTP_PORT || 465),
  secure: String(process.env.SMTP_SECURE || 'true') === 'true',
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  fromName: process.env.MAIL_FROM_NAME || '위플랫폼',
  from: process.env.MAIL_FROM || process.env.SMTP_USER || '',
  interval: Number(process.env.MAIL_SEND_INTERVAL_MS || 1500),
};

let transporter = null;
function getTransporter() {
  if (!SMTP.user || !SMTP.pass) throw new Error('SMTP 계정(SMTP_USER/SMTP_PASS)이 설정되지 않았습니다.');
  if (!transporter) {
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
  return { host: SMTP.host, port: SMTP.port, secure: SMTP.secure, user: SMTP.user, from: SMTP.from, configured: !!(SMTP.user && SMTP.pass) };
}

async function verifySmtp() {
  const t = getTransporter();
  await t.verify();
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
      db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(String(e.message || e).slice(0, 500), s.id);
      db.prepare('UPDATE campaigns SET failed = failed + 1 WHERE id = ?').run(cid);
    }
    await new Promise(r => setTimeout(r, SMTP.interval));
  }
  db.prepare("UPDATE campaigns SET status = 'done', finished_at = datetime('now','localtime') WHERE id = ?").run(cid);
  running.delete(cid);
}

async function sendTestMail({ to, subject, body, document, senderName }) {
  const t = getTransporter();
  const vars = { '업체명': '테스트업체', '회사명': '테스트업체', '업종': '테스트', '발송자': senderName || SMTP.fromName };
  await t.sendMail({
    from: `"${senderName || SMTP.fromName}" <${SMTP.from}>`,
    to,
    subject: '[테스트] ' + applyTemplate(subject, vars),
    html: bodyToHtml(body, vars),
    attachments: document ? [{ filename: document.filename, path: path.join(UPLOAD_DIR, document.stored) }] : [],
  });
}

module.exports = { smtpStatus, verifySmtp, createCampaign, runCampaign, sendTestMail, SMTP };
