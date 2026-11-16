// 로그인 없이 열리는 경로: 자료 다운로드 링크(/d), 수신거부(/u), 발송사 웹훅(/api/webhooks/*), 웹사이트 문의 폼(/api/public/inquiry)
const express = require('express');
const path = require('path');
const fs = require('fs');
const { db, UPLOAD_DIR, normalizeEmail } = require('../db');
const mailer = require('../services/mailer');
const hooks = require('../services/webhooks');

const router = express.Router();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, body) => `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} - 위플랫폼</title>
<style>body{margin:0;background:#f5f6f8;font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;color:#222}.box{max-width:520px;margin:60px auto;background:#fff;border:1px solid #e4e6ea;border-radius:14px;padding:32px 28px;line-height:1.7}h1{font-size:20px;margin:0 0 12px}p{margin:8px 0}.muted{color:#6b7075;font-size:13px}button,.btn{display:inline-block;background:#111;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:14px;cursor:pointer;text-decoration:none}.brand{font-weight:800;letter-spacing:.3px;margin-bottom:18px}</style></head>
<body><div class="box"><div class="brand">Weplatform</div>${body}</div></body></html>`;

// ---- 자료(회사소개서 · 레퍼런스) 다운로드: 메일 본문의 {자료링크} ----
router.get('/d/:token', (req, res) => {
  const t = mailer.readToken(req.params.token);
  if (!t || t.kind !== 'd') return res.status(404).send(page('링크 오류', '<h1>유효하지 않은 링크입니다</h1><p class="muted">메일의 링크를 다시 확인해 주세요.</p>'));
  const [docId, sendId] = t.parts.map(Number);
  const d = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId);
  if (!d) return res.status(404).send(page('자료 없음', '<h1>자료를 찾을 수 없습니다</h1><p class="muted">자료가 교체되었거나 삭제되었습니다. contact@weplatform.kr로 문의해 주세요.</p>'));
  const file = path.join(UPLOAD_DIR, d.stored);
  if (!fs.existsSync(file)) return res.status(404).send(page('자료 없음', '<h1>자료 파일이 준비되지 않았습니다</h1><p class="muted">잠시 후 다시 시도해 주세요.</p>'));
  if (sendId > 0) {
    try { db.prepare("UPDATE sends SET doc_opens = COALESCE(doc_opens,0) + 1, opened_at = COALESCE(opened_at, datetime('now','localtime')) WHERE id = ?").run(sendId); } catch { /* 기록 실패는 무시 */ }
  }
  res.download(file, d.filename);
});

// ---- 수신거부: 확인 페이지(GET) → 처리(POST). 메일 보안 스캐너가 링크만 열어도 처리되지 않게 한다 ----
function parseUnsub(token) {
  const t = mailer.readToken(token);
  if (!t || t.kind !== 'u') return null;
  const sendId = Number(t.parts[0]) || 0;
  let email = '';
  try { email = normalizeEmail(Buffer.from(t.parts[1] || '', 'base64url').toString('utf8')); } catch { email = ''; }
  return { sendId, email };
}
router.get('/u/:token', (req, res) => {
  const u = parseUnsub(req.params.token);
  if (!u || !u.email) return res.status(404).send(page('링크 오류', '<h1>유효하지 않은 링크입니다</h1>'));
  res.send(page('수신거부', `<h1>메일 수신거부</h1><p><b>${esc(u.email)}</b> 주소로 더 이상 위플랫폼의 안내 메일을 보내지 않도록 처리합니다.</p>
    <form method="post"><button type="submit">수신거부 확인</button></form><p class="muted">처리 후에는 같은 주소로 영업 안내 메일이 발송되지 않습니다.</p>`));
});
router.post('/u/:token', express.urlencoded({ extended: false }), (req, res) => {
  const u = parseUnsub(req.params.token);
  if (!u || !u.email) return res.status(404).send(page('링크 오류', '<h1>유효하지 않은 링크입니다</h1>'));
  const s = u.sendId ? db.prepare('SELECT * FROM sends WHERE id = ?').get(u.sendId) : null;
  hooks.blockEmail(u.email, '수신거부(링크 클릭)', s ? s.company_name : '');
  if (s) db.prepare("UPDATE sends SET unsubscribed_at = COALESCE(unsubscribed_at, datetime('now','localtime')), reply_status = CASE WHEN reply_status = '미응답' THEN '거절' ELSE reply_status END, reply_memo = CASE WHEN reply_memo = '' THEN '자동 반영: 수신거부' ELSE reply_memo END WHERE id = ?").run(s.id);
  res.send(page('수신거부 완료', `<h1>수신거부가 완료되었습니다</h1><p><b>${esc(u.email)}</b> 주소는 발송 제외 목록에 등록되었습니다.</p><p class="muted">감사합니다. 문의: contact@weplatform.kr</p>`));
});

// ---- 발송사 웹훅 ----
const webhook = (handler) => (req, res) => {
  if (!hooks.checkToken(req)) return res.status(401).json({ ok: false, error: 'invalid token' });
  let results = [];
  try { results = handler(req.body); } catch (e) { console.error('[webhook]', e); return res.status(500).json({ ok: false }); }
  res.json({ ok: true, handled: results.length });
};
router.post('/api/webhooks/brevo', express.json({ limit: '2mb' }), webhook(hooks.handleBrevo));
router.post('/api/webhooks/resend', express.json({ limit: '2mb' }), webhook(hooks.handleResend));

// ---- 웹사이트 문의/진단 신청 수신 ----
router.options('/api/public/inquiry', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.sendStatus(204);
});
router.post('/api/public/inquiry', express.json({ limit: '1mb' }), (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const b = req.body || {};
  if (!b.company && !b.name && !b.email) return res.status(400).json({ error: 'company/name/email 중 하나는 필요합니다.' });
  const r = db.prepare('INSERT INTO inquiries(type, company, name, email, phone, industry, message, source, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(b.type === '진단신청' ? '진단신청' : '문의', b.company || '', b.name || '', normalizeEmail(b.email), b.phone || '', b.industry || '', b.message || '', 'web', '신규');
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});

module.exports = router;
