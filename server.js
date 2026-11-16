// 시작 순서: 보관소에서 DB·업로드 파일을 먼저 되살린 뒤에 앱(app.js)을 연다.
// (Render 무료 플랜은 재시작·재배포 때 디스크가 비워지므로, DB 파일을 열기 전에 복구해야 한다.)
require('dotenv').config();
const persist = require('./src/services/persist');

// 백그라운드 작업(발송·수신 확인·저장)에서 처리되지 않은 오류가 나도 서버가 통째로 꺼지지 않게 기록만 한다.
// (서버가 꺼지면 사이트에 "502 Bad Gateway"가 표시된다)
process.on('unhandledRejection', (e) => { console.error('[server] 처리되지 않은 오류(unhandledRejection):', e); });

persist.restoreAtBoot()
  .catch((e) => { console.error('[persist] 복구 중 오류:', e); })
  .then(() => { require('./app'); });
