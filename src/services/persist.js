// 데이터 영구 보관
// Render 무료 플랜은 절전에서 깨어나거나 재배포될 때마다 디스크가 비워져 DB(발송 내역·업체 DB·자료·설정)가 사라진다.
// 그래서 DB 스냅샷과 업로드 파일을 Cloudflare D1 보관소(relay Worker의 /store/*)에 올려 두고, 서버가 켜질 때 내려받아 되살린다.
//
//   켜질 때   : restoreAtBoot()  — DB를 열기 전에 호출. 스냅샷과 업로드 파일을 내려받는다.
//   실행 중   : start(db)        — 5초마다 변경 여부를 확인해, 변경이 멎으면(또는 45초가 지나면) 스냅샷을 올린다.
//   꺼질 때   : SIGTERM을 받으면 마지막 스냅샷을 올리고 종료한다.
//
// 환경변수
//   DATA_STORE_KEY    : 보관 이름(예: weplatform-prod). 비어 있으면 보관 기능을 쓰지 않는다 (로컬 개발 기본값).
//   DATA_STORE_URL    : 보관소 주소. 비어 있으면 MAIL_RELAY_URL
//   DATA_STORE_SECRET : 보관소 비밀키. 비어 있으면 MAIL_RELAY_SECRET
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { DATA_DIR, UPLOAD_DIR, DB_FILE } = require('../paths');

const CHUNK_CHARS = 600000;        // 조각 하나의 base64 길이
const TICK_MS = 5000;              // 변경 확인 주기
const QUIET_MS = 8000;             // 마지막 변경 뒤 이만큼 조용하면 저장
const MAX_WAIT_MS = 15 * 60000;    // 변경이 계속 이어져도 이 시간 안에는 저장
// 저장과 저장 사이 최소 간격. 스냅샷은 DB 전체(약 2MB)라 자주 올리면 Render 무료 전송량(월 5GB)을 금방 쓴다
// (2분마다면 하루 약 1.6GB). 10분이면 하루 종일 바뀌어도 하루 최대 약 330MB. 배포·종료 때는 SIGTERM에서 마지막 변경을 올린다.
const MIN_GAP_MS = 10 * 60000;
const HISTORY_DAYS = 14;           // 날짜별 사본 보관 일수

const state = {
  configured: false,   // 환경변수가 갖춰졌는지
  enabled: false,      // 저장이 실제로 동작하는지 (복구 단계가 확실히 끝났을 때만 true)
  restored: null,      // 'snapshot' | 'empty' | null
  restoredAt: null,
  snapshotSavedAt: null, // 복구한 스냅샷이 저장된 시각
  lastSavedAt: null,
  lastSize: 0,
  files: 0,
  pending: false,
  error: '',
};

let dbRef = null;
let timer = null;
let busy = false;
let lastSeen = 0;
let lastChangeAt = 0;
let dirtySince = 0;
let lastSaveAt = 0;
let lastHistoryDay = '';
const bootAt = Date.now();          // 이 서버가 시작된 시각 (재배포 때 이전 서버와 구분)
const remoteFiles = new Set();

function cfg() {
  const key = String(process.env.DATA_STORE_KEY || '').trim();
  const url = String(process.env.DATA_STORE_URL || process.env.MAIL_RELAY_URL || '').trim().replace(/\/+$/, '');
  const secret = String(process.env.DATA_STORE_SECRET || process.env.MAIL_RELAY_SECRET || '').trim();
  return { key, url, secret, ok: !!(key && url && secret) };
}
const k = (suffix) => `${cfg().key}/${suffix}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);   // 한국 날짜

async function callOnce(method, route, params, body, { text = false, timeout = 30000 } = {}) {
  const c = cfg();
  const u = new URL(`${c.url}/store/${route}`);
  for (const [name, value] of Object.entries(params || {})) u.searchParams.set(name, String(value));
  const headers = { Authorization: `Bearer ${c.secret}` };
  if (body != null) headers['Content-Type'] = 'text/plain';
  const res = await fetch(u, { method, headers, body: body != null ? body : undefined, signal: AbortSignal.timeout(timeout) });
  if (text && res.ok) return res.text();
  let data = null;
  try { data = await res.json(); } catch { /* JSON이 아닌 응답 */ }
  if (!res.ok || !data || data.ok === false) {
    const err = new Error((data && data.error) || `보관소 응답 오류 (HTTP ${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// 일시적인 오류(네트워크·5xx·429)는 잠시 뒤 다시 시도한다. 인증 실패(401)나 잘못된 요청은 바로 포기한다.
async function call(method, route, params, body, opts = {}) {
  const tries = opts.tries || 4;
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await callOnce(method, route, params, body, opts); } catch (e) {
      lastErr = e;
      const transient = !e.status || e.status >= 500 || e.status === 429;
      if (!transient || i === tries - 1) break;
      await sleep(600 * (i + 1) * (i + 1));
    }
  }
  throw lastErr;
}

async function putObject(key, buffer, meta = {}) {
  const version = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  const b64 = buffer.toString('base64');
  const chunks = Math.max(1, Math.ceil(b64.length / CHUNK_CHARS));
  for (let i = 0; i < chunks; i++) {
    await call('PUT', 'chunk', { key, version, seq: i }, b64.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS), { timeout: 60000 });
  }
  return call('POST', 'commit', { key, version, chunks, size: buffer.length, meta: JSON.stringify(meta) });
}

async function getObject(key) {
  const meta = await call('GET', 'meta', { key });
  if (!meta.exists) return null;
  const parts = [];
  for (let i = 0; i < meta.chunks; i++) {
    parts.push(await call('GET', 'chunk', { key, version: meta.version, seq: i }, null, { text: true, timeout: 60000 }));
  }
  const buffer = Buffer.from(parts.join(''), 'base64');
  if (buffer.length !== meta.size) throw new Error(`보관된 데이터 크기가 맞지 않습니다 (${buffer.length}/${meta.size}).`);
  return { buffer, meta };
}

// ---------- 켜질 때: 복구 ----------
async function restoreAtBoot() {
  const c = cfg();
  state.configured = c.ok;
  if (!c.key) return state;                       // 보관 기능을 쓰지 않는 환경 (로컬 개발)
  if (!c.ok) { state.error = '보관소 주소 또는 비밀키가 설정되지 않았습니다 (MAIL_RELAY_URL / MAIL_RELAY_SECRET).'; return state; }

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  try {
    const snap = await getObject(k('db'));
    if (snap) {
      const raw = zlib.gunzipSync(snap.buffer);
      if (raw.subarray(0, 15).toString('latin1') !== 'SQLite format 3') throw new Error('보관된 스냅샷이 올바른 DB 파일이 아닙니다.');
      for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB_FILE + ext); } catch { /* 없으면 넘어간다 */ } }
      fs.writeFileSync(DB_FILE, raw);
      state.restored = 'snapshot';
      state.snapshotSavedAt = snap.meta.updated_at;
      state.lastSavedAt = snap.meta.updated_at;
      state.lastSize = snap.buffer.length;
    } else {
      state.restored = 'empty';                   // 보관된 것이 아직 없음 → 지금 DB로 첫 스냅샷을 만든다
    }
    state.restoredAt = new Date().toISOString();
    state.enabled = true;
  } catch (e) {
    // 복구에 실패한 채로 저장을 켜면 빈 DB가 보관본을 덮어쓰므로, 저장을 끈 채로 시작하고 화면에 알린다.
    state.error = `보관소에서 데이터를 불러오지 못했습니다: ${e.message}`;
    console.error('[persist] ' + state.error);
    return state;
  }

  try {
    const list = await call('GET', 'list', { prefix: k('files/') });
    for (const item of list.items) remoteFiles.add(item.key.slice(k('files/').length));
    for (const name of remoteFiles) await downloadFile(name);
  } catch (e) {
    state.error = `업로드 파일 일부를 불러오지 못했습니다: ${e.message}`;   // 실행 중에 다시 시도한다
    console.error('[persist] ' + state.error);
  }
  state.files = remoteFiles.size;
  console.log(`[persist] 복구 완료: ${state.restored === 'snapshot' ? `스냅샷(${state.snapshotSavedAt})` : '보관본 없음(새로 시작)'}, 파일 ${remoteFiles.size}개`);
  return state;
}

function safeName(name) { return name && name === path.basename(name) && !name.startsWith('.'); }

async function downloadFile(name) {
  if (!safeName(name)) return;
  const dest = path.join(UPLOAD_DIR, name);
  if (fs.existsSync(dest)) return;
  const obj = await getObject(k('files/' + name));
  if (obj) fs.writeFileSync(dest, obj.buffer);
}

// ---------- 실행 중: 저장 ----------
const totalChanges = () => Number(dbRef.prepare('SELECT total_changes() AS n').get().n);
let ignoredChanges = 0;
function changes() { return totalChanges() - ignoredChanges; }
// 상태 표시용 값(마지막 수신 확인 시각 등)만 바꾸는 쓰기는 스냅샷을 새로 올릴 이유가 아니다 — 5분마다 DB 전체를 올리지 않게 센 수에서 뺀다
function quiet(fn) {
  if (!dbRef) return fn();
  const before = totalChanges();
  try { return fn(); } finally { ignoredChanges += totalChanges() - before; }
}

async function saveSnapshot() {
  const tmp = path.join(DATA_DIR, 'snapshot.tmp');
  try { fs.unlinkSync(tmp); } catch { /* 없으면 넘어간다 */ }
  dbRef.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);     // 쓰는 중에도 일관된 사본을 만든다
  const raw = await fs.promises.readFile(tmp);
  try { fs.unlinkSync(tmp); } catch { /* noop */ }
  // 압축은 별도 스레드에서: DB가 커져도 요청 처리(헬스 체크 포함)가 막히지 않게 한다
  const gz = await new Promise((resolve, reject) => zlib.gzip(raw, (e, out) => (e ? reject(e) : resolve(out))));
  const rssMb = Math.round(process.memoryUsage().rss / 1048576);
  state.rssMb = rssMb;
  if (rssMb > 350) console.warn(`[persist] 메모리 사용량 ${rssMb}MB (Render 무료 플랜 한도 512MB)`);

  // 재배포 중에는 이전 서버와 새 서버가 잠깐 함께 떠 있다. 더 나중에 시작한 서버가 이미 저장했다면
  // 이 서버(이전 서버)는 저장을 멈춰 새 서버의 데이터를 덮어쓰지 않는다.
  const cur = await call('GET', 'meta', { key: k('db') });
  if (cur.exists) {
    let m = {};
    try { m = JSON.parse(cur.meta || '{}'); } catch { /* 예전 형식 */ }
    if (Number(m.bootAt) > bootAt) {
      state.enabled = false;
      state.error = '더 나중에 시작된 서버가 저장을 이어받아 이 서버의 저장을 멈췄습니다.';
      clearInterval(timer);
      console.log('[persist] ' + state.error);
      return;
    }
  }

  const done = await putObject(k('db'), gz, { savedBy: 'auto', bootAt });
  state.lastSavedAt = done.updated_at;
  state.lastSize = gz.length;
  // 오늘(한국 시간) 올린 스냅샷 횟수·용량 — 전송량 확인용
  const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  if (state.uploadDay !== today) { state.uploadDay = today; state.savesToday = 0; state.uploadedTodayBytes = 0; }
  state.savesToday += 1;
  state.uploadedTodayBytes += Math.ceil(gz.length * 4 / 3);          // base64로 올라간다
  lastSaveAt = Date.now();

  // 날짜별 사본: 하루의 첫 저장 때 한 벌 더 올려 두고, 오래된 것은 지운다 (실수로 지운 데이터를 되찾는 용도)
  const day = today();
  if (day !== lastHistoryDay) {
    try {
      const has = await call('GET', 'meta', { key: k('history/' + day) });
      if (!has.exists) await putObject(k('history/' + day), gz, { savedBy: 'daily' });
      lastHistoryDay = day;
      const list = await call('GET', 'list', { prefix: k('history/') });
      const keep = new Date(Date.now() + 9 * 3600 * 1000 - HISTORY_DAYS * 86400000).toISOString().slice(0, 10);
      for (const item of list.items) {
        if (item.key.slice(k('history/').length) < keep) await call('POST', 'delete', { key: item.key });
      }
    } catch (e) { console.error('[persist] 날짜별 사본 저장 실패: ' + e.message); }
  }
}

// 업로드 파일: 자료 목록(documents)에 있는 파일만 보관하고, 목록에서 지워진 파일은 보관소에서도 지운다.
async function syncFiles() {
  const wanted = new Set(dbRef.prepare('SELECT stored FROM documents').all().map((r) => r.stored).filter(safeName));
  for (const name of wanted) {
    const local = path.join(UPLOAD_DIR, name);
    if (remoteFiles.has(name)) {
      if (!fs.existsSync(local)) await downloadFile(name);            // 복구 때 못 받은 파일
    } else if (fs.existsSync(local)) {
      await putObject(k('files/' + name), fs.readFileSync(local));
      remoteFiles.add(name);
    }
  }
  for (const name of Array.from(remoteFiles)) {
    if (!wanted.has(name)) { await call('POST', 'delete', { key: k('files/' + name) }); remoteFiles.delete(name); }
  }
  state.files = remoteFiles.size;
}

async function tick(force = false) {
  if (!state.enabled || !dbRef || busy) return;
  busy = true;
  try {
    const now = Date.now();
    const n = changes();
    if (n !== lastSeen) { lastSeen = n; lastChangeAt = now; if (!dirtySince) dirtySince = now; }
    state.pending = !!dirtySince;
    await syncFiles();
    const due = dirtySince && (force || ((now - lastChangeAt >= QUIET_MS || now - dirtySince >= MAX_WAIT_MS) && now - lastSaveAt >= MIN_GAP_MS));
    if (due) {
      const mark = dirtySince;
      dirtySince = 0;
      try { await saveSnapshot(); } catch (e) { dirtySince = mark; throw e; }
      state.pending = !!dirtySince;
    }
    if (state.enabled) state.error = '';
  } catch (e) {
    state.error = `보관소 저장 실패: ${e.message}`;
    console.error('[persist] ' + state.error);
  } finally {
    busy = false;
  }
}

// 지금 바로 저장 (화면의 "지금 저장" 버튼, 종료 직전)
async function flush({ always = false, waitMs = 60000 } = {}) {
  if (!state.enabled || !dbRef) return status();
  const until = Date.now() + waitMs;
  while (busy && Date.now() < until) await sleep(100);
  if (always && !dirtySince) dirtySince = Date.now();
  await tick(true);
  return status();
}

function start(db) {
  dbRef = db;
  if (!state.enabled) return;
  lastSeen = changes();
  if (state.restored === 'empty') dirtySince = Date.now();     // 첫 스냅샷을 바로 만든다
  timer = setInterval(() => { tick(); }, TICK_MS);
  let stopping = false;
  const onStop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    try { await Promise.race([flush({ waitMs: 15000 }), sleep(25000)]); } catch { /* noop */ }
    process.exit(0);
  };
  process.on('SIGTERM', onStop);
  process.on('SIGINT', onStop);
}

function status() {
  return {
    configured: state.configured,
    enabled: state.enabled,
    restored: state.restored,
    restoredAt: state.restoredAt,
    snapshotSavedAt: state.snapshotSavedAt,
    lastSavedAt: state.lastSavedAt,
    lastSize: state.lastSize,
    savesToday: state.savesToday || 0,
    uploadedTodayMB: Math.round((state.uploadedTodayBytes || 0) / 104857.6) / 10,
    files: state.files,
    rssMb: state.rssMb || Math.round(process.memoryUsage().rss / 1048576),
    pending: state.pending,
    error: state.error,
    name: cfg().key,
  };
}

module.exports = { restoreAtBoot, start, flush, status, quiet, cfg, k, putObject, getObject };
