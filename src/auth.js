const ADMIN_ID = process.env.ADMIN_ID || 'weplatform01';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

function checkLogin(id, pw) {
  if (!ADMIN_PASSWORD) return false;
  return id === ADMIN_ID && pw === ADMIN_PASSWORD;
}

function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: '로그인이 필요합니다.' });
  return res.redirect('/login.html');
}

module.exports = { checkLogin, requireAuth, ADMIN_ID };
