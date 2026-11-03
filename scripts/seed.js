// 최초 실행 시 seed/ 폴더의 영업금지 리스트·기광고주 리스트를 DB에 적재
const fs = require('fs');
const path = require('path');

function seedIfEmpty() {
  const { db } = require('../src/db');
  const seedDir = path.join(__dirname, '..', 'seed');
  try {
    const blockedCount = db.prepare('SELECT COUNT(*) AS n FROM blocked').get().n;
    const blockedFile = path.join(seedDir, 'blocked.json');
    if (blockedCount === 0 && fs.existsSync(blockedFile)) {
      const items = JSON.parse(fs.readFileSync(blockedFile, 'utf8'));
      const ins = db.prepare('INSERT INTO blocked(name, website, email, phone, reason, registered_at) VALUES (?, ?, ?, ?, ?, ?)');
      db.prepare('BEGIN').run();
      for (const it of items) ins.run(it.name, it.website || '', it.email || '', it.phone || '', '구글시트 영업금지리스트', it.registered_at || '');
      db.prepare('COMMIT').run();
      console.log(`[seed] blocked: ${items.length}`);
    }
    const advCount = db.prepare('SELECT COUNT(*) AS n FROM advertisers').get().n;
    const advFile = path.join(seedDir, 'advertisers.json');
    if (advCount === 0 && fs.existsSync(advFile)) {
      const items = JSON.parse(fs.readFileSync(advFile, 'utf8'));
      const ins = db.prepare('INSERT INTO advertisers(name, website, email, industry, note) VALUES (?, ?, ?, ?, ?)');
      db.prepare('BEGIN').run();
      for (const it of items) {
        const [name, website, email, industry] = Array.isArray(it) ? it : [it.name, it.website, it.email, it.industry];
        ins.run(name, website || '', email || '', industry || '', '구글시트 기광고주');
      }
      db.prepare('COMMIT').run();
      console.log(`[seed] advertisers: ${items.length}`);
    }
  } catch (e) {
    try { db.prepare('ROLLBACK').run(); } catch { /* noop */ }
    console.error('[seed] failed:', e.message);
  }
}

if (require.main === module) { require('dotenv').config(); seedIfEmpty(); }
module.exports = { seedIfEmpty };
