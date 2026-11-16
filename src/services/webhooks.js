// 발송사 웹훅(Brevo · Resend) 처리와 공개 링크(자료 열람 · 수신거부)
//   - 전달 완료   → sends.delivered_at
//   - 반송(hard) · 차단 · 잘못된 주소 → 해당 발송 건 실패 + 영업정지 리스트(자동 제외)에 추가
//   - 스팸 신고 · 수신거부           → 영업정지 리스트에 추가
// 웹훅 주소: POST {PUBLIC_URL}/api/webhooks/brevo?token=...  /  POST {PUBLIC_URL}/api/webhooks/resend?token=...
//   token = 관리 › API 관리의 WEBHOOK_TOKEN (Brevo·Resend 대시보드에 등록한 주소에 그대로 포함)
const crypto = require('crypto');
const { db, getConfig, normalizeEmail } = require('../db');

const now = () => {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

function webhookToken() { return String(getConfig('WEBHOOK_TOKEN') || '').trim(); }
function checkToken(req) {
  const t = webhookToken();
  if (!t) return false;
  const given = String(req.query.token || '');
  return given.length === t.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(t));
}

// 영업정지 리스트에 주소 추가 (이미 있으면 건너뜀)
function blockEmail(email, reason, name = '') {
  email = normalizeEmail(email);
  if (!email) return false;
  const dup = db.prepare('SELECT id FROM blocked WHERE lower(email) LIKE ?').get(`%${email}%`);
  if (dup) return false;
  db.prepare('INSERT INTO blocked(name, website, email, phone, reason, registered_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name || email, '', email, '', reason, new Date().toISOString().slice(0, 10));
  return true;
}

// 발송 건 찾기: 발송사 메시지 ID → (없으면) 주소 기준 최근 발송
function findSend(provider, providerId, email) {
  let s = null;
  if (providerId) {
    const id = String(providerId).trim();
    s = db.prepare('SELECT * FROM sends WHERE provider = ? AND (provider_id = ? OR message_id = ?) ORDER BY id DESC LIMIT 1').get(provider, id, id)
      || db.prepare('SELECT * FROM sends WHERE provider_id = ? OR message_id = ? ORDER BY id DESC LIMIT 1').get(id, id);
  }
  if (!s && email) s = db.prepare("SELECT * FROM sends WHERE email = ? AND status IN ('sent','failed') ORDER BY id DESC LIMIT 1").get(normalizeEmail(email));
  return s;
}

// 공통 이벤트 반영. kind: delivered | bounce | soft_bounce | blocked | invalid | spam | unsubscribe | other
function applyEvent({ provider, kind, email, providerId, detail }) {
  const s = findSend(provider, providerId, email);
  const result = { kind, email, matched: !!s };
  if (kind === 'delivered') {
    if (s && !s.delivered_at) db.prepare('UPDATE sends SET delivered_at = ? WHERE id = ?').run(now(), s.id);
    return result;
  }
  if (kind === 'bounce' || kind === 'blocked' || kind === 'invalid') {
    if (s && s.status === 'sent') {
      db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run(('반송: ' + (detail || kind)).slice(0, 500), s.id);
      db.prepare('UPDATE campaigns SET sent = MAX(sent - 1, 0), failed = failed + 1 WHERE id = ?').run(s.campaign_id);
    }
    result.blocked = blockEmail(email, `자동 제외: 반송(${provider}${detail ? ' · ' + String(detail).slice(0, 60) : ''})`, s ? s.company_name : '');
    return result;
  }
  if (kind === 'soft_bounce') {
    if (s && s.status === 'sent') db.prepare("UPDATE sends SET error = ? WHERE id = ?").run(('일시 반송: ' + (detail || '')).slice(0, 500), s.id);
    return result;
  }
  if (kind === 'spam') {
    if (s) db.prepare("UPDATE sends SET reply_status = CASE WHEN reply_status = '미응답' THEN '거절' ELSE reply_status END, reply_memo = ?, unsubscribed_at = COALESCE(unsubscribed_at, ?) WHERE id = ?").run('자동 반영: 스팸 신고', now(), s.id);
    result.blocked = blockEmail(email, `자동 제외: 스팸 신고(${provider})`, s ? s.company_name : '');
    return result;
  }
  if (kind === 'unsubscribe') {
    if (s) db.prepare("UPDATE sends SET reply_status = CASE WHEN reply_status = '미응답' THEN '거절' ELSE reply_status END, reply_memo = ?, unsubscribed_at = COALESCE(unsubscribed_at, ?) WHERE id = ?").run('자동 반영: 수신거부', now(), s.id);
    result.blocked = blockEmail(email, `수신거부(${provider})`, s ? s.company_name : '');
    return result;
  }
  return result;
}

// ---- Brevo: 트랜잭션 웹훅. 본문은 이벤트 1건(JSON) 또는 배열 ----
//   event: request | delivered | hard_bounce | soft_bounce | blocked | spam | invalid_email | deferred | unsubscribed | opened | click | error
function handleBrevo(body) {
  const list = Array.isArray(body) ? body : [body];
  const out = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const map = { delivered: 'delivered', hard_bounce: 'bounce', blocked: 'blocked', invalid_email: 'invalid', soft_bounce: 'soft_bounce', spam: 'spam', complaint: 'spam', unsubscribed: 'unsubscribe', unsubscribe: 'unsubscribe' };
    const kind = map[String(ev.event || '').toLowerCase()] || 'other';
    const providerId = ev['message-id'] || ev.messageId || ev.message_id || '';
    out.push(applyEvent({ provider: 'brevo', kind, email: ev.email, providerId, detail: ev.reason || ev.event }));
  }
  return out;
}

// ---- Resend: {type, created_at, data:{email_id, to:[...], ...}} ----
//   type: email.sent | email.delivered | email.delivery_delayed | email.bounced | email.complained | email.opened | email.clicked
function handleResend(body) {
  if (!body || typeof body !== 'object') return [];
  const type = String(body.type || '').toLowerCase();
  const d = body.data || {};
  const map = { 'email.delivered': 'delivered', 'email.bounced': 'bounce', 'email.complained': 'spam', 'email.delivery_delayed': 'soft_bounce' };
  const kind = map[type] || 'other';
  const bounceType = d.bounce && d.bounce.type ? String(d.bounce.type).toLowerCase() : '';
  const finalKind = kind === 'bounce' && bounceType && /transient|soft/.test(bounceType) ? 'soft_bounce' : kind;
  const to = Array.isArray(d.to) ? d.to : [d.to].filter(Boolean);
  return to.map((email) => applyEvent({ provider: 'resend', kind: finalKind, email, providerId: d.email_id, detail: d.bounce ? `${d.bounce.type || ''} ${d.bounce.message || d.bounce.subType || ''}`.trim() : type }));
}

module.exports = { checkToken, webhookToken, handleBrevo, handleResend, applyEvent, blockEmail };
