// 데이터 폴더 경로 (DB 파일과 업로드 파일). DB를 열기 전에 보관소에서 복구해야 하므로 db.js와 분리해 둔다.
const path = require('path');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'app.db');

module.exports = { DATA_DIR, UPLOAD_DIR, DB_FILE };
