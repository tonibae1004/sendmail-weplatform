// 시작 순서: 보관소에서 DB·업로드 파일을 먼저 되살린 뒤에 앱(app.js)을 연다.
// (Render 무료 플랜은 재시작·재배포 때 디스크가 비워지므로, DB 파일을 열기 전에 복구해야 한다.)
require('dotenv').config();
const persist = require('./src/services/persist');

persist.restoreAtBoot()
  .catch((e) => { console.error('[persist] 복구 중 오류:', e); })
  .then(() => { require('./app'); });
