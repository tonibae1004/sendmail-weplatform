// 시작 순서: 보관소(Cloudflare)에서 상태·광고 데이터를 먼저 되살린 뒤 서버를 연다. (Render 무료 플랜은 재시작 때 디스크가 비워진다)
require('dotenv').config();
const fs = require('fs');
const path = require('path');
process.env.DATA_STORE_KEY = process.env.STUDIO_STORE_KEY || 'weplatform-studio'; // 메일 사이트 보관과 분리
const persist = require('../src/services/persist');
const DATA_FILE = process.env.STUDIO_DATA_FILE || path.join(__dirname, '..', 'data', 'studio.json');
const FILES = { state: DATA_FILE, ads: DATA_FILE.replace(/.json$/, '') + '-ads.json' };
global.__studioRemote = { ok: false, files: FILES, persist };

(async () => {
  if (persist.cfg().ok) {
    try {
      for (const [name, file] of Object.entries(FILES)) {
        const o = await persist.getObject(persist.k('studio-' + name + '.json'));
        if (o) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, o.buffer); console.log('[studio] 보관소에서 복구:', name, o.buffer.length + 'B'); }
      }
      global.__studioRemote.ok = true; // 복구 단계가 끝난 뒤에만 보관소에 저장한다 (빈 값으로 덮어쓰기 방지)
    } catch (e) { console.error('[studio] 보관소 복구 실패 — 보관소 저장은 비활성:', e.message); }
  } else console.warn('[studio] DATA_STORE_URL/SECRET 미설정 — 재시작 시 데이터가 사라질 수 있습니다.');
  require('./server.js');
})();
