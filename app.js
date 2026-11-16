require('dotenv').config();
const express = require('express');
const cookieSession = require('cookie-session');
const path = require('path');
const { db, DATA_DIR, normalizeEmail, getSetting, setSetting } = require('./src/db');
const { checkLogin, requireAuth } = require('./src/auth');
const api = require('./src/routes/api');
const { seedIfEmpty } = require('./scripts/seed');
const persist = require('./src/services/persist');

// 2026-11-16 메일 계정 교체: 예전에 화면(관리 › API 관리)에서 저장한 값을 한 번만 모두 지우고,
// 새 Gmail 계정 주소와 공식 발송 주소만 채워 둔다. 앱 비밀번호는 코드에 두지 않고 화면에서 직접 입력한다.
if (!getSetting('API_RESET_20261116')) {
  api.resetApiSettings({
    MAIL_PROVIDER: 'gmail',
    GMAIL_USER: 'weplatform0@gmail.com',
    MAIL_FROM: 'contact@weplatform.kr',
    MAIL_REPLY_TO: 'contact@weplatform.kr',
  });
  setSetting('API_RESET_20261116', new Date().toISOString());
  console.log('[settings] API 관리 저장값을 초기화하고 새 Gmail 계정 주소를 적용했습니다.');
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieSession({
  name: 'wp_session',
  keys: [process.env.SESSION_SECRET || 'weplatform-dev-secret'],
  maxAge: 12 * 60 * 60 * 1000,
  sameSite: 'lax',
  httpOnly: true,
}));

// ---- 공개 엔드포인트 (웹사이트 문의/진단 신청 수신용) ----
app.post('/api/public/inquiry', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const b = req.body || {};
  if (!b.company && !b.name && !b.email) return res.status(400).json({ error: 'company/name/email 중 하나는 필요합니다.' });
  const r = db.prepare('INSERT INTO inquiries(type, company, name, email, phone, industry, message, source, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(b.type === '진단신청' ? '진단신청' : '문의', b.company || '', b.name || '', normalizeEmail(b.email), b.phone || '', b.industry || '', b.message || '', 'web', '신규');
  res.json({ ok: true, id: Number(r.lastInsertRowid) });
});
app.options('/api/public/inquiry', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.sendStatus(204);
});
// 상태 확인: 비밀 값 없이 메일 설정 여부만 알려 준다
app.get('/healthz', (req, res) => {
  let mail = null;
  try {
    const m = require('./src/services/mailer').smtpConfig();
    mail = { provider: m.provider, mode: m.relayUrl ? 'relay' : 'direct', account: !!(m.user && m.pass), relaySecret: !!m.relaySecret };
    mail.fromDomain = String(m.from || '').split('@')[1] || '';          // 주소 전체는 노출하지 않고 도메인만 알린다
    mail.replyToDomain = String(m.replyTo || '').split('@')[1] || '';
    mail.lastRelay = require('./src/services/mailer').lastRelay();       // 마지막 중계 호출 소요 시간(진단용, 개인정보 없음)
    mail.naver =!!(require('./src/db').getConfig('NAVER_CLIENT_ID') && require('./src/db').getConfig('NAVER_CLIENT_SECRET'));
  } catch { /* noop */ }
  let inbox = null;
  try { const i = require('./src/services/inbox').inboxStatus(); inbox = { lastCheck: i.lastCheck, lastResult: i.lastResult, pollMinutes: i.pollMinutes }; } catch { /* noop */ }
  const s = persist.status();
  res.json({ ok: true, mail, inbox, storage: { enabled: s.enabled, restored: s.restored, snapshotSavedAt: s.snapshotSavedAt, lastSavedAt: s.lastSavedAt, files: s.files, pending: s.pending, error: s.error ? true : false } });
});

// ---- 인증 ----
app.post('/api/login', (req, res) => {
  const { id, password } = req.body || {};
  if (checkLogin(String(id || '').trim(), String(password || ''))) {
    req.session.user = { id: String(id).trim(), at: Date.now() };
    return res.json({ ok: true });
  }
  res.status(401).json({ error: '아이디 또는 비밀번호가 올바르지 않습니다.' });
});
app.post('/api/logout', (req, res) => { req.session = null; res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ user: (req.session && req.session.user) || null }));

// ---- 정적 파일 (로그인 페이지는 공개) ----
app.get('/login.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets')));

app.use(requireAuth);
app.use('/api', api);
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---- 에러 핸들러 ----
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || '서버 오류' });
});

seedIfEmpty();
persist.start(db);                                // 변경된 데이터를 보관소에 자동 저장
require('./src/services/inbox').startPolling();   // Gmail 받은편지함 자동 확인 (회신·반송 반영)

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`weplatform sales automation listening on :${PORT} (data: ${DATA_DIR})`);
});
