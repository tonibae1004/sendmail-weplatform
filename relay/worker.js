// 위플랫폼 메일 중계 (Cloudflare Worker)
// Render 무료 플랜은 외부 SMTP 포트(25·465·587)가 막혀 있어, 사이트가 HTTPS로 이 Worker에 메일을 넘기면
// Worker가 메일 서버(Gmail smtp.gmail.com:465 또는 하이웍스 smtps.hiworks.com:465)에 대신 접속해 전달한다.
// 받은편지함(POP3, 하이웍스 pop3s.hiworks.com:995)도 같은 방식으로 대신 읽는다. 하이웍스는 해외 IP 접속을 받지 않아 Worker를 서울 리전에서 실행한다.
//
//   POST /verify  : 접속 + 로그인만 확인
//   POST /send    : 본문(raw MIME, CRLF, dot-stuffing 완료)을 그대로 전달
//   POST /sendbatch : 한 번의 접속으로 여러 통을 연달아 전달 (대량 발송용, 아래 설명)
//
// 요청 헤더
//   Authorization: Bearer <RELAY_SECRET>
//   X-Smtp-Host / X-Smtp-Port          : 접속할 SMTP 서버 (ALLOWED_HOSTS에 있는 호스트만 허용)
//   X-Smtp-User / X-Smtp-Pass          : base64(UTF-8)
//   X-Mail-From / X-Rcpt-To            : 봉투 발신자 / 수신자(쉼표 구분) — /send 전용
import { connect } from 'cloudflare:sockets';

const MAX_BYTES = 24 * 1024 * 1024;          // Gmail 메시지 한도(25MB)보다 조금 작게
const MAX_RCPT = 50;
// 연결이 안 되는 경우 빨리 포기해 사이트가 곧바로 재시도하게 한다.
const CONNECT_TIMEOUT_MS = 8000;
const enc = new TextEncoder();
const dec = new TextDecoder();
const ADDR_RE = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

class SmtpError extends Error {
  constructor(stage, message, code) { super(message); this.stage = stage; this.code = code; }
}

function safeEqual(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i % (y.length || 1)];
  return diff === 0 && y.length > 0;
}

function withTimeout(promise, ms, stage, message) {
  let timer;
  const t = new Promise((_, reject) => { timer = setTimeout(() => reject(new SmtpError(stage, message)), ms); });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer));
}

class Smtp {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.buf = '';
  }

  // 여러 줄 응답("250-..." 반복 후 "250 ...")의 마지막 줄까지 읽는다
  async reply(stage) {
    for (;;) {
      let start = 0;
      for (;;) {
        const nl = this.buf.indexOf('\r\n', start);
        if (nl < 0) break;
        const line = this.buf.slice(start, nl);
        start = nl + 2;
        if (/^\d{3}(?: |$)/.test(line)) {
          const text = this.buf.slice(0, nl).replace(/\r\n/g, ' ').trim();
          this.buf = this.buf.slice(start);
          return { code: Number(line.slice(0, 3)), text };
        }
      }
      const { value, done } = await withTimeout(this.reader.read(), 60000, stage, 'SMTP 서버 응답 시간 초과');
      if (done) throw new SmtpError(stage, 'SMTP 서버가 연결을 종료했습니다.');
      this.buf += dec.decode(value, { stream: true });
    }
  }

  async expect(stage, okClasses) {
    const r = await this.reply(stage);
    if (!okClasses.includes(Math.floor(r.code / 100))) throw new SmtpError(stage, r.text, r.code);
    return r;
  }

  async cmd(line, stage, okClasses = [2]) {
    await this.writer.write(enc.encode(line + '\r\n'));
    return this.expect(stage, okClasses);
  }

  release() {
    this.reader.releaseLock();
    this.writer.releaseLock();
  }
}

// 접속 → 인사 → (STARTTLS) → EHLO → AUTH
async function openSession({ host, port, user, pass, ehlo, plaintext }) {
  const implicitTls = port === 465;
  const secureTransport = plaintext ? 'off' : (implicitTls ? 'on' : 'starttls');
  const t0 = Date.now();
  const timing = {};
  let socket;
  try {
    socket = connect({ hostname: host, port }, { secureTransport, allowHalfOpen: false });
    await withTimeout(socket.opened, CONNECT_TIMEOUT_MS, 'connect', `${host}:${port} 연결 시간 초과`);
  } catch (e) {
    if (e instanceof SmtpError) throw e;
    throw new SmtpError('connect', `${host}:${port} 연결 실패: ${e.message}`);
  }
  timing.connectMs = Date.now() - t0;
  let smtp = new Smtp(socket);
  await smtp.expect('greeting', [2]);
  timing.greetingMs = Date.now() - t0;
  await smtp.cmd(`EHLO ${ehlo}`, 'ehlo');
  timing.helloMs = Date.now() - t0;
  if (secureTransport === 'starttls') {
    await smtp.cmd('STARTTLS', 'starttls');
    smtp.release();
    socket = socket.startTls();
    smtp = new Smtp(socket);
    await smtp.cmd(`EHLO ${ehlo}`, 'ehlo');
  }
  // AUTH PLAIN: base64("\0" + user + "\0" + pass) — user/pass는 UTF-8 바이트 그대로
  const token = btoa('\u0000' + user + '\u0000' + pass);
  await smtp.cmd(`AUTH PLAIN ${token}`, 'auth');
  timing.authMs = Date.now() - t0;
  return { smtp, socket, timing };
}

async function closeSession(session) {
  if (!session) return;
  try { await withTimeout(session.smtp.cmd('QUIT', 'quit', [2, 4, 5]), 5000, 'quit', 'quit timeout'); } catch { /* noop */ }
  try { await session.socket.close(); } catch { /* noop */ }
}

// kind: 'smtp'(X-Smtp-* 헤더, 기본 465) 또는 'pop3'(X-Pop3-* 헤더, 기본 995)
function readTarget(request, env, kind = 'smtp') {
  const h = request.headers;
  const label = kind.toUpperCase();
  const host = (h.get(`x-${kind}-host`) || '').trim().toLowerCase();
  const port = Number(h.get(`x-${kind}-port`) || (kind === 'pop3' ? 995 : 465));
  const allowed = String(env.ALLOWED_HOSTS || 'smtp.gmail.com,smtps.hiworks.com,pop3s.hiworks.com').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!host || !allowed.includes(host)) throw new SmtpError('request', `허용되지 않은 ${label} 호스트입니다: ${host || '(없음)'}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SmtpError('request', '잘못된 포트입니다.');
  let user, pass;
  try { user = atob(h.get(`x-${kind}-user`) || ''); pass = atob(h.get(`x-${kind}-pass`) || ''); }
  catch { throw new SmtpError('request', `${label} 계정 헤더 형식이 잘못되었습니다.`); }
  if (!user || !pass) throw new SmtpError('request', `${label} 계정이 전달되지 않았습니다.`);
  // 로컬 개발(wrangler dev) 전용: 테스트용 가짜 SMTP 서버에 평문으로 접속
  const plaintext = env.DEV_PLAINTEXT === '1' && (host === '127.0.0.1' || host === 'localhost');
  return { host, port, user, pass, plaintext, ehlo: new URL(request.url).hostname };
}

async function handleVerify(request, env) {
  const target = readTarget(request, env);
  const session = await openSession(target);
  const timing = session.timing;
  await closeSession(session);
  return json({ ok: true, timing });
}

async function handleSend(request, env) {
  const target = readTarget(request, env);
  const from = (request.headers.get('x-mail-from') || '').trim();
  const rcpts = (request.headers.get('x-rcpt-to') || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ADDR_RE.test(from)) throw new SmtpError('request', '발신 주소 형식이 잘못되었습니다.');
  if (!rcpts.length || rcpts.length > MAX_RCPT || !rcpts.every((r) => ADDR_RE.test(r))) throw new SmtpError('request', '수신 주소 형식이 잘못되었습니다.');

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BYTES) throw new SmtpError('request', '메일 크기가 24MB를 넘습니다.');
  const body = new Uint8Array(await request.arrayBuffer());
  if (!body.length) throw new SmtpError('request', '메일 본문이 비어 있습니다.');
  if (body.length > MAX_BYTES) throw new SmtpError('request', '메일 크기가 24MB를 넘습니다.');
  const n = body.length;
  const endsWithCrlf = n >= 2 && body[n - 2] === 13 && body[n - 1] === 10;

  let session;
  try {
    session = await openSession(target);
    const { smtp } = session;
    await smtp.cmd(`MAIL FROM:<${from}>`, 'mail');
    for (const r of rcpts) await smtp.cmd(`RCPT TO:<${r}>`, 'rcpt');
    await smtp.cmd('DATA', 'data', [3]);
    await smtp.writer.write(body);
    await smtp.writer.write(enc.encode(endsWithCrlf ? '.\r\n' : '\r\n.\r\n'));
    const done = await smtp.expect('data-end', [2]);
    return json({ ok: true, response: done.text, accepted: rcpts });
  } finally {
    await closeSession(session);
  }
}

// ---------------------------------------------------------------------------
// POST /sendbatch : 한 번의 접속·로그인으로 여러 통을 연달아 보낸다 (메일마다 접속·로그인하지 않아 훨씬 빠르다)
//   본문: [4바이트 길이][JSON {messages:[{to, pre, post, shared}]}][공통 첨부 바이트(base64 텍스트)]
//   각 메일 = pre + (shared면 공통 첨부) + post. pre/post는 CRLF·dot-stuffing이 끝난 상태.
//   응답: {ok:true, results:[{ok} | {ok:false, code, stage, error, temp, stop, ambiguous}]}
//         results가 messages보다 짧으면 나머지는 보내지 않은 것이므로 사이트가 다시 보낸다.
// ---------------------------------------------------------------------------
const BATCH_MAX_MESSAGES = 60;
const BATCH_MAX_BYTES = 40 * 1024 * 1024;

async function sendOne(smtp, from, m, shared) {
  let stage = 'mail';
  try {
    await smtp.cmd(`MAIL FROM:<${from}>`, 'mail');
    stage = 'rcpt';
    await smtp.cmd(`RCPT TO:<${m.to}>`, 'rcpt');
    stage = 'data';
    await smtp.cmd('DATA', 'data', [3]);
    stage = 'data-end';
    await smtp.writer.write(enc.encode(m.pre));
    if (m.shared) await smtp.writer.write(shared);
    if (m.post) await smtp.writer.write(enc.encode(m.post));
    const tail = m.post || (m.shared ? '' : m.pre);
    await smtp.writer.write(enc.encode(tail.endsWith('\r\n') ? '.\r\n' : '\r\n.\r\n'));
    await smtp.expect('data-end', [2]);
    return { ok: true };
  } catch (e) {
    const code = e instanceof SmtpError ? (e.code || null) : null;
    const base = { ok: false, code, stage: (e instanceof SmtpError && e.stage) || stage, error: String((e && e.message) || e) };
    // 서버가 답을 준 거절: 400대는 잠시 뒤 재시도할 일시 거절 → 이 접속은 멈춘다 / 500대는 이 수신자만 실패
    if (code) {
      if (code >= 400 && code < 500) return { ...base, temp: true, stop: true };
      if (base.stage !== 'data-end') {
        try { await smtp.cmd('RSET', 'rset'); } catch { return { ...base, stop: true }; }
      }
      return base;
    }
    // 답 없이 끊김·시간 초과: 이 메일이 전달됐는지 알 수 없다 → 자동 재시도하지 않고 접속을 닫는다
    return { ...base, stop: true, ambiguous: stage === 'data' || stage === 'data-end' };
  }
}

// ---------------------------------------------------------------------------
// 공통 첨부 보관 (KV) — 사이트가 첨부(MIME base64 줄)를 한 번만 올리고, /sendbatch는 X-Shared-Key로 꺼내 쓴다.
// 예전에는 묶음마다 첨부 전체(10MB PDF ≈ 14MB)를 사이트에서 다시 올려 Render 무료 전송량(월 5GB)을 다 썼다.
//   POST /attach/put?key=  : 본문 = 첨부 바이트 (30일 보관)
// ---------------------------------------------------------------------------
const ATTACH_KEY_RE = /^[a-z0-9_-]{8,100}$/i;
let attachCache = { key: '', bytes: null };      // 같은 isolate 안에서는 KV를 다시 읽지 않는다

async function handleAttachPut(request, env) {
  if (!env.ATTACH) throw new SmtpError('request', '첨부 보관소(KV)가 연결되지 않았습니다.');
  const key = new URL(request.url).searchParams.get('key') || '';
  if (!ATTACH_KEY_RE.test(key)) throw new SmtpError('request', '첨부 키 형식이 잘못되었습니다.');
  const bytes = await request.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new SmtpError('request', '첨부 크기가 잘못되었습니다.');
  await env.ATTACH.put(key, bytes, { expirationTtl: 30 * 86400 });
  attachCache = { key, bytes: new Uint8Array(bytes) };
  return json({ ok: true, key, size: bytes.byteLength });
}

async function loadAttach(env, key) {
  if (attachCache.key === key && attachCache.bytes) return attachCache.bytes;
  if (!env.ATTACH || !ATTACH_KEY_RE.test(key)) throw new SmtpError('shared-missing', '첨부 보관소를 쓸 수 없습니다.');
  const buf = await env.ATTACH.get(key, 'arrayBuffer');
  if (!buf) throw new SmtpError('shared-missing', '보관된 첨부가 없습니다. 다시 올려 주세요.');
  attachCache = { key, bytes: new Uint8Array(buf) };
  return attachCache.bytes;
}

async function handleSendBatch(request, env) {
  const target = readTarget(request, env);
  const from = (request.headers.get('x-mail-from') || '').trim();
  if (!ADDR_RE.test(from)) throw new SmtpError('request', '발신 주소 형식이 잘못되었습니다.');
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > BATCH_MAX_BYTES) throw new SmtpError('request', '한 번에 보내는 크기가 40MB를 넘습니다.');
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length < 6 || body.length > BATCH_MAX_BYTES) throw new SmtpError('request', '요청 본문 크기가 잘못되었습니다.');
  const metaLen = new DataView(body.buffer, body.byteOffset, 4).getUint32(0);
  if (metaLen < 2 || 4 + metaLen > body.length) throw new SmtpError('request', '요청 형식이 잘못되었습니다.');
  let messages;
  try { messages = JSON.parse(dec.decode(body.subarray(4, 4 + metaLen))).messages; } catch { messages = null; }
  let shared = body.subarray(4 + metaLen);
  if (!Array.isArray(messages) || !messages.length || messages.length > BATCH_MAX_MESSAGES) throw new SmtpError('request', '메일 목록이 비어 있거나 너무 많습니다.');
  const sharedKey = (request.headers.get('x-shared-key') || '').trim();
  if (!shared.length && sharedKey && messages.some((m) => m && m.shared)) shared = await loadAttach(env, sharedKey);
  for (const m of messages) {
    if (!m || !ADDR_RE.test(String(m.to)) || typeof m.pre !== 'string' || (m.post != null && typeof m.post !== 'string')) throw new SmtpError('request', '메일 항목 형식이 잘못되었습니다.');
    if (m.shared && !shared.length) throw new SmtpError('request', '공통 첨부가 전달되지 않았습니다.');
    if (m.pre.length + (m.post || '').length + (m.shared ? shared.length : 0) > MAX_BYTES) throw new SmtpError('request', '메일 크기가 24MB를 넘습니다.');
  }

  let session;
  const results = [];
  let timing = null;
  try {
    session = await openSession(target);
    timing = { ...session.timing };
    const t1 = Date.now();
    for (const m of messages) {
      const r = await sendOne(session.smtp, from, m, shared);
      results.push(r);
      if (r.stop) break;
    }
    timing.sendMs = Date.now() - t1;
  } finally {
    await closeSession(session);
  }
  return json({ ok: true, results, timing });
}

// ---------------------------------------------------------------------------
// POP3 (받은편지함 읽기) — pop3s.hiworks.com:995
//   POST /pop3/verify : 로그인 + STAT
//   POST /pop3/uidl   : 메일 고유번호 목록
//   POST /pop3/top    : JSON {uidls:[...], lines} → 각 메일의 머리글 + 본문 앞부분(base64, dot-stuffing 상태 그대로)
// ---------------------------------------------------------------------------
const POP3_MAX_BATCH = 25;
const POP3_MAX_MSG_BYTES = 1024 * 1024;

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function indexOfBytes(buf, seq, from) {
  outer: for (let i = Math.max(0, from); i <= buf.length - seq.length; i++) {
    for (let j = 0; j < seq.length; j++) if (buf[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}
const CRLF = new Uint8Array([13, 10]);
const END = new Uint8Array([13, 10, 46, 13, 10]);   // "\r\n.\r\n"

class Pop3 {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.buf = new Uint8Array(0);
  }

  async fill(stage) {
    const { value, done } = await withTimeout(this.reader.read(), 60000, stage, 'POP3 서버 응답 시간 초과');
    if (done) throw new SmtpError(stage, 'POP3 서버가 연결을 종료했습니다.');
    const next = new Uint8Array(this.buf.length + value.length);
    next.set(this.buf); next.set(value, this.buf.length);
    this.buf = next;
  }

  // 응답 한 건을 읽는다. multi=true면 "\r\n.\r\n"까지의 본문(Uint8Array)을 함께 돌려준다.
  async read(stage, multi) {
    let lineEnd;
    while ((lineEnd = indexOfBytes(this.buf, CRLF, 0)) < 0) await this.fill(stage);
    const status = dec.decode(this.buf.subarray(0, lineEnd));
    if (!status.startsWith('+OK')) {
      this.buf = this.buf.slice(lineEnd + 2);
      throw new SmtpError(stage, status.replace(/^-ERR\s*/, '') || 'POP3 오류');
    }
    if (!multi) { this.buf = this.buf.slice(lineEnd + 2); return { status, body: null }; }
    let end, searchFrom = lineEnd;
    while ((end = indexOfBytes(this.buf, END, searchFrom)) < 0) {
      searchFrom = Math.max(lineEnd, this.buf.length - 4);
      await this.fill(stage);
    }
    const body = end === lineEnd ? new Uint8Array(0) : this.buf.slice(lineEnd + 2, end + 2);
    this.buf = this.buf.slice(end + 5);
    return { status, body };
  }

  async cmd(line, stage, multi = false) {
    await this.writer.write(enc.encode(line + '\r\n'));
    return this.read(stage, multi);
  }

  async uidl() {
    const { body } = await this.cmd('UIDL', 'uidl', true);
    return dec.decode(body).split('\r\n').filter(Boolean).map((l) => {
      const [n, id] = l.trim().split(/\s+/);
      return { n: Number(n), uidl: id };
    }).filter((x) => x.n && x.uidl);
  }
}

async function openPop3({ host, port, user, pass, plaintext }) {
  let socket;
  try {
    socket = connect({ hostname: host, port }, { secureTransport: plaintext ? 'off' : 'on', allowHalfOpen: false });
    await withTimeout(socket.opened, CONNECT_TIMEOUT_MS, 'connect', `${host}:${port} 연결 시간 초과`);
  } catch (e) {
    if (e instanceof SmtpError) throw e;
    throw new SmtpError('connect', `${host}:${port} 연결 실패: ${e.message}`);
  }
  const pop = new Pop3(socket);
  await pop.read('greeting', false);
  await pop.cmd(`USER ${user}`, 'auth');
  await pop.cmd(`PASS ${pass}`, 'auth');
  return pop;
}

async function closePop3(pop) {
  if (!pop) return;
  try { await withTimeout(pop.cmd('QUIT', 'quit'), 5000, 'quit', 'quit timeout'); } catch { /* noop */ }
  try { await pop.socket.close(); } catch { /* noop */ }
}

async function handlePop3(request, env, action) {
  const target = readTarget(request, env, 'pop3');
  if (/[\r\n]/.test(target.user) || /[\r\n]/.test(target.pass)) throw new SmtpError('request', 'POP3 계정 형식이 잘못되었습니다.');
  let wanted = [], lines = 200;
  if (action === 'top') {
    let body;
    try { body = await request.json(); } catch { throw new SmtpError('request', '요청 본문(JSON) 형식이 잘못되었습니다.'); }
    wanted = Array.isArray(body.uidls) ? body.uidls.map(String).slice(0, POP3_MAX_BATCH) : [];
    lines = Math.min(1000, Math.max(0, Number(body.lines) || 200));
    if (!wanted.length) throw new SmtpError('request', '가져올 메일이 지정되지 않았습니다.');
  }
  let pop;
  try {
    pop = await openPop3(target);
    if (action === 'verify') {
      const { status } = await pop.cmd('STAT', 'stat');
      const m = status.match(/\+OK\s+(\d+)\s+(\d+)/);
      return json({ ok: true, count: m ? Number(m[1]) : 0, size: m ? Number(m[2]) : 0 });
    }
    const list = await pop.uidl();
    if (action === 'uidl') return json({ ok: true, count: list.length, list });
    const byId = new Map(list.map((x) => [x.uidl, x.n]));
    const messages = [], missing = [];
    for (const id of wanted) {
      const n = byId.get(id);
      if (!n) { missing.push(id); continue; }
      const { body } = await pop.cmd(`TOP ${n} ${lines}`, 'top', true);
      const truncated = body.length > POP3_MAX_MSG_BYTES;
      messages.push({ uidl: id, truncated, raw: toBase64(truncated ? body.subarray(0, POP3_MAX_MSG_BYTES) : body) });
    }
    return json({ ok: true, messages, missing });
  } finally {
    await closePop3(pop);
  }
}

// ---------- 데이터 보관소 (/store/*) ----------
// 사이트가 DB 스냅샷·업로드 파일을 base64 조각으로 나눠 올린다. 조각을 모두 올린 뒤 commit 해야 현재 버전이 바뀌므로
// 올리는 도중 사이트가 꺼져도 직전 버전이 그대로 남는다.
//   GET  /store/meta?key=                       : 현재 버전 정보
//   PUT  /store/chunk?key=&version=&seq=        : 조각 올리기 (본문 = base64 텍스트)
//   GET  /store/chunk?key=&version=&seq=        : 조각 내려받기
//   POST /store/commit?key=&version=&chunks=&size=&meta= : 새 버전 확정 + 이전 버전 조각 삭제
//   GET  /store/list?prefix=                    : 키 목록
//   POST /store/delete?key=                     : 삭제
const MAX_CHUNK_CHARS = 1500000;             // D1 한 칸 한도(2MB)보다 작게
let storeReady = false;

async function ensureStore(env) {
  if (storeReady) return;
  await env.STORE.batch([
    env.STORE.prepare('CREATE TABLE IF NOT EXISTS objects (key TEXT PRIMARY KEY, version TEXT NOT NULL, chunks INTEGER NOT NULL, size INTEGER NOT NULL, meta TEXT, updated_at TEXT NOT NULL)'),
    env.STORE.prepare('CREATE TABLE IF NOT EXISTS chunks (key TEXT NOT NULL, version TEXT NOT NULL, seq INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (key, version, seq))'),
    env.STORE.prepare('CREATE TABLE IF NOT EXISTS wake (id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL, at INTEGER NOT NULL, updated_at TEXT NOT NULL)'),
  ]);
  storeReady = true;
}

async function handleStore(request, env, url) {
  if (!env.STORE) return json({ ok: false, stage: 'store', error: '보관소(D1)가 연결되지 않았습니다.' }, 500);
  await ensureStore(env);
  const op = url.pathname.slice('/store/'.length);
  const q = url.searchParams;
  const key = q.get('key') || '';
  const version = q.get('version') || '';
  const seq = Number(q.get('seq'));
  const method = request.method;
  const bad = (message) => json({ ok: false, stage: 'request', error: message }, 400);
  const needKey = () => !key || key.length > 400;

  if (op === 'meta' && method === 'GET') {
    if (needKey()) return bad('key가 필요합니다.');
    const row = await env.STORE.prepare('SELECT version, chunks, size, meta, updated_at FROM objects WHERE key = ?').bind(key).first();
    return json(row ? { ok: true, exists: true, ...row } : { ok: true, exists: false });
  }
  if (op === 'chunk' && method === 'PUT') {
    if (needKey() || !version || !Number.isInteger(seq) || seq < 0) return bad('key/version/seq가 필요합니다.');
    const data = await request.text();
    if (!data || data.length > MAX_CHUNK_CHARS) return bad('조각 크기가 잘못되었습니다.');
    await env.STORE.prepare('INSERT OR REPLACE INTO chunks(key, version, seq, data) VALUES (?, ?, ?, ?)').bind(key, version, seq, data).run();
    return json({ ok: true });
  }
  if (op === 'chunk' && method === 'GET') {
    if (needKey() || !version || !Number.isInteger(seq)) return bad('key/version/seq가 필요합니다.');
    const row = await env.STORE.prepare('SELECT data FROM chunks WHERE key = ? AND version = ? AND seq = ?').bind(key, version, seq).first();
    if (!row) return json({ ok: false, stage: 'store', error: '조각이 없습니다.' }, 404);
    return new Response(row.data, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
  }
  if (op === 'commit' && method === 'POST') {
    const chunks = Number(q.get('chunks'));
    const size = Number(q.get('size'));
    if (needKey() || !version || !Number.isInteger(chunks) || chunks < 1 || !Number.isInteger(size)) return bad('key/version/chunks/size가 필요합니다.');
    const have = await env.STORE.prepare('SELECT COUNT(*) AS n FROM chunks WHERE key = ? AND version = ?').bind(key, version).first();
    if (!have || have.n !== chunks) return json({ ok: false, stage: 'store', error: `조각 수가 맞지 않습니다 (${have ? have.n : 0}/${chunks}).` }, 409);
    const now = new Date().toISOString();
    await env.STORE.batch([
      env.STORE.prepare('INSERT INTO objects(key, version, chunks, size, meta, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET version = excluded.version, chunks = excluded.chunks, size = excluded.size, meta = excluded.meta, updated_at = excluded.updated_at')
        .bind(key, version, chunks, size, q.get('meta') || '', now),
      env.STORE.prepare('DELETE FROM chunks WHERE key = ? AND version <> ?').bind(key, version),
    ]);
    return json({ ok: true, version, updated_at: now });
  }
  if (op === 'list' && method === 'GET') {
    const prefix = q.get('prefix') || '';
    const { results } = await env.STORE.prepare('SELECT key, size, updated_at FROM objects WHERE key >= ? AND key < ? ORDER BY key LIMIT 5000').bind(prefix, prefix + '￿').all();
    return json({ ok: true, items: results || [] });
  }
  if (op === 'delete' && method === 'POST') {
    if (needKey()) return bad('key가 필요합니다.');
    await env.STORE.batch([
      env.STORE.prepare('DELETE FROM objects WHERE key = ?').bind(key),
      env.STORE.prepare('DELETE FROM chunks WHERE key = ?').bind(key),
    ]);
    return json({ ok: true });
  }
  return json({ ok: false, error: 'not found' }, 404);
}

// ---------------------------------------------------------------------------
// 예약 발송 깨우기 — Render 무료 서버는 15분 동안 접속이 없으면 잠들어, 예약 시각이 돼도 스스로 발송하지 못한다.
//   POST /wake/set  {at, url} : 사이트가 다음 예약 시각(epoch ms, 0 = 없음)과 자기 주소를 알려 준다
//   cron(5분마다)             : 예약 시각 4분 전부터 6시간 뒤까지 사이트의 /healthz를 불러 깨운다
//                               (깨어난 사이트가 예약을 보내고 다음 시각을 다시 알려 주면 멈춘다)
// ---------------------------------------------------------------------------
const WAKE_BEFORE_MS = 4 * 60 * 1000;
const WAKE_UNTIL_MS = 6 * 3600 * 1000;

async function handleWakeSet(request, env) {
  if (!env.STORE) throw new SmtpError('request', '보관소(D1)가 연결되지 않았습니다.');
  await ensureStore(env);
  let b;
  try { b = await request.json(); } catch { throw new SmtpError('request', '요청 형식이 잘못되었습니다.'); }
  const at = Number(b && b.at) || 0;
  const url = String((b && b.url) || '').replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) throw new SmtpError('request', '사이트 주소는 https://호스트 형식이어야 합니다.');
  await env.STORE.prepare('INSERT INTO wake(id, url, at, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET url = excluded.url, at = excluded.at, updated_at = excluded.updated_at')
    .bind(url, at, new Date().toISOString()).run();
  return json({ ok: true, at, url });
}

async function wakeTick(env) {
  if (!env.STORE) return;
  await ensureStore(env);
  const row = await env.STORE.prepare('SELECT url, at FROM wake WHERE id = 1').first();
  if (!row || !row.at) return;
  const now = Date.now();
  if (now < row.at - WAKE_BEFORE_MS || now > row.at + WAKE_UNTIL_MS) return;
  try { await fetch(row.url + '/healthz', { signal: AbortSignal.timeout(60000) }); } catch { /* 다음 cron에 다시 */ }
}

const ROUTES = {
  '/verify': (request, env) => handleVerify(request, env),
  '/send': (request, env) => handleSend(request, env),
  '/sendbatch': (request, env) => handleSendBatch(request, env),
  '/attach/put': (request, env) => handleAttachPut(request, env),
  '/wake/set': (request, env) => handleWakeSet(request, env),
  '/pop3/verify': (request, env) => handlePop3(request, env, 'verify'),
  '/pop3/uidl': (request, env) => handlePop3(request, env, 'uidl'),
  '/pop3/top': (request, env) => handlePop3(request, env, 'top'),
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(wakeTick(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') return json({ ok: true, service: 'weplatform-mail-relay' });
    const isStore = url.pathname.startsWith('/store/');
    const route = isStore ? (req, e) => handleStore(req, e, url) : ROUTES[url.pathname];
    if (!route || (!isStore && request.method !== 'POST')) return json({ ok: false, error: 'not found' }, 404);

    if (!env.RELAY_SECRET) return json({ ok: false, stage: 'relay', error: '중계 서버에 RELAY_SECRET이 설정되지 않았습니다.' }, 500);
    const auth = request.headers.get('authorization') || '';
    if (!auth.startsWith('Bearer ') || !safeEqual(auth.slice(7), env.RELAY_SECRET)) {
      return json({ ok: false, stage: 'relay', error: '중계 서버 인증 실패 (RELAY_SECRET 불일치)' }, 401);
    }

    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof SmtpError) {
        const status = e.stage === 'request' ? 400 : 502;
        return json({ ok: false, stage: e.stage, code: e.code || null, error: e.message }, status);
      }
      return json({ ok: false, stage: 'relay', error: String((e && e.message) || e) }, 500);
    }
  },
};
