require('dotenv').config();
const express = require('express');
const cookieSession = require('cookie-session');
const path = require('path');
const { db, DATA_DIR } = require('./src/db');
const { checkLogin, requireAuth } = require('./src/auth');
const api = require('./src/routes/api');
const publicRoutes = require('./src/routes/public');
const { seedIfEmpty } = require('./scripts/seed');
const persist = require('./src/services/persist');
const mailer = require('./src/services/mailer');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cookieSession({
  name: 'wp_session',
  keys: [process.env.SESSION_SECRET || 'weplatform-dev-secret'],
  maxAge: 12 * 60 * 60 * 1000,
  sameSite: 'lax',
  httpOnly: true,
}));

// ---- 공개 경로: 자료 링크(/d) · 수신거부(/u) · 발송사 웹훅(/api/webhooks) · 웹사이트 문의 폼(/api/public/inquiry) ----
app.use(publicRoutes);
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// 상태 확인: 비밀 값 없이 설정 여부만 알려 준다
app.get('/healthz', (req, res) => {
  let mail = null;
  try {
    const m = mailer.mailStatus();
    mail = {
      provider: m.provider, mode: m.mode, configured: m.configured,
      fromDomain: String(m.from || '').split('@')[1] || '',           // 주소 전체는 노출하지 않고 도메인만 알린다
      quota: m.provider === 'api' ? { used: m.quota.used, limit: m.quota.limit, scheduled: m.quota.scheduled, brevo: m.quota.brevo.configured, resend: m.quota.resend.configured, dryRun: m.quota.dryRun } : undefined,
      lastRelay: m.mode === 'relay' ? mailer.lastRelay() : undefined,
      naver: !!(require('./src/db').getConfig('NAVER_CLIENT_ID') && require('./src/db').getConfig('NAVER_CLIENT_SECRET')),
    };
  } catch { /* noop */ }
  let inbox = null;
  try { const i = require('./src/services/inbox').inboxStatus(); inbox = { provider: i.provider, configured: i.configured, lastCheck: i.lastCheck, lastResult: i.lastResult, pollMinutes: i.pollMinutes }; } catch { /* noop */ }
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
  // 발송사(Brevo·Resend)가 돌려준 401/403 을 그대로 내리면 화면이 "로그인 필요"로 오해해 로그아웃된다 → 발송사 오류는 502
  const status = err.provider ? 502 : (err.status || 500);
  res.status(status).json({ error: err.message || '서버 오류', kind: err.kind, provider: err.provider });
});

seedIfEmpty();
{ const n = require('./src/db').normalizeIndustries(); if (n) console.log(`[db] 업종 이름 통일: ${n}행 (예: 생활/주방 → 생활주방)`); }
{
  const { dedupeCompanies, applyWebsiteIndustryRules } = require('./src/db');
  const d = dedupeCompanies();
  if (d.removed) console.log(`[db] 중복 업체 정리: ${d.merged}곳으로 합치고 ${d.removed}건 삭제 — ${d.examples.join(' | ')}`);
  const g = applyWebsiteIndustryRules();
  if (g) console.log(`[db] 웹사이트에 gift가 들어간 업체 ${g}곳 → B2B 업종`);
}
persist.start(db);                                // 변경된 데이터를 보관소에 자동 저장
require('./src/services/inbox').startPolling();   // 받은편지함 자동 확인 (회신·반송·문의 반영)
mailer.startScheduler();                          // 한도 초과로 예약된 발송 건을 시각이 되면 실행

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => {
  console.log(`weplatform sendmail listening on :${PORT} (data: ${DATA_DIR}, mail: ${mailer.mailProvider()})`);
});
