// 최소 POP3 클라이언트 (TLS 전용) - hiworks pop3s.hiworks.com:995
const tls = require('tls');

class Pop3 {
  constructor({ host, port = 995, timeout = 30000 }) {
    this.host = host; this.port = Number(port); this.timeout = timeout;
    this.buf = Buffer.alloc(0); this.waiter = null; this.socket = null; this.error = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host: this.host, port: this.port, servername: this.host });
      this.socket = s;
      s.setTimeout(this.timeout, () => { this._fail(new Error('POP3 서버 응답 시간 초과')); s.destroy(); });
      s.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._drain(); });
      s.on('error', (e) => { this._fail(e); reject(e); });
      s.on('close', () => this._fail(new Error('POP3 연결이 종료되었습니다.')));
      this._read(false).then(resolve, reject);   // 서버 인사말(+OK)
    });
  }

  _fail(e) {
    this.error = this.error || e;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(this.error); }
  }

  // multi=false: 한 줄 응답, multi=true: "\r\n.\r\n"으로 끝나는 여러 줄 응답
  _read(multi) {
    return new Promise((resolve, reject) => {
      if (this.error) return reject(this.error);
      this.waiter = { multi, resolve, reject };
      this._drain();
    });
  }

  _drain() {
    const w = this.waiter;
    if (!w) return;
    const firstEnd = this.buf.indexOf('\r\n');
    if (firstEnd < 0) return;
    const status = this.buf.slice(0, firstEnd).toString('utf8');
    if (!status.startsWith('+OK')) {
      this.buf = this.buf.slice(firstEnd + 2);
      this.waiter = null;
      return w.reject(new Error(status.replace(/^-ERR\s*/, '')));
    }
    if (!w.multi) {
      this.buf = this.buf.slice(firstEnd + 2);
      this.waiter = null;
      return w.resolve({ status, body: null });
    }
    // 본문이 비어 있으면 "+OK\r\n.\r\n" 형태이므로 상태 줄의 CRLF부터 검색
    const end = this.buf.indexOf('\r\n.\r\n', firstEnd);
    if (end < 0) return;
    const body = end === firstEnd ? Buffer.alloc(0) : this.buf.slice(firstEnd + 2, end + 2);
    this.buf = this.buf.slice(end + 5);
    this.waiter = null;
    w.resolve({ status, body });
  }

  cmd(line, multi = false) {
    const p = this._read(multi);
    this.socket.write(line + '\r\n');
    return p;
  }

  async login(user, pass) {
    await this.cmd('USER ' + user);
    await this.cmd('PASS ' + pass);
  }

  async stat() {
    const { status } = await this.cmd('STAT');
    const m = status.match(/\+OK\s+(\d+)\s+(\d+)/);
    return { count: m ? Number(m[1]) : 0, size: m ? Number(m[2]) : 0 };
  }

  // [{ n, uidl }] (오래된 순)
  async uidl() {
    const { body } = await this.cmd('UIDL', true);
    return body.toString('utf8').split('\r\n').filter(Boolean).map((l) => {
      const [n, id] = l.trim().split(/\s+/);
      return { n: Number(n), uidl: id };
    }).filter((x) => x.n && x.uidl);
  }

  // 헤더 + 본문 앞부분(lines 줄)만 가져옴 → 첨부파일 전체를 내려받지 않음
  async top(n, lines = 200) {
    const { body } = await this.cmd(`TOP ${n} ${lines}`, true);
    // dot-unstuffing: 줄 맨 앞의 ".."을 "."으로
    return Buffer.from(body.toString('binary').replace(/(^|\r\n)\.\./g, '$1.'), 'binary');
  }

  // 여러 통을 한 번에: [{n, uidl}] → Map(uidl → Buffer)
  async topMany(list, lines = 200) {
    const out = new Map();
    for (const m of list) out.set(m.uidl, await this.top(m.n, lines));
    return out;
  }

  async quit() {
    try { await this.cmd('QUIT'); } catch { /* noop */ }
    try { this.socket.end(); } catch { /* noop */ }
  }
}

// 중계 서버(Cloudflare Worker) 경유 POP3 — Pop3와 같은 메서드 모양
// 하이웍스는 해외 IP 접속을 받지 않으므로 해외 서버(Render)에서는 이 경로로 받은편지함을 읽는다.
class RelayPop3 {
  constructor({ host, port = 995, relayUrl, relaySecret }) {
    this.host = host; this.port = Number(port);
    this.relayUrl = String(relayUrl).replace(/\/+$/, ''); this.relaySecret = relaySecret;
    this.error = null; this.socket = null;
  }

  async connect() { /* 요청마다 Worker가 접속 */ }
  async login(user, pass) { this.user = user; this.pass = pass; }

  // 연결 단계 실패(Worker가 서울 밖에서 실행된 경우)는 재시도
  async call(pathname, body) {
    let lastErr;
    for (let attempt = 1; attempt <= 8; attempt++) {
      try { this.error = null; return await this.callOnce(pathname, body); }
      catch (e) { lastErr = e; if (e.relay !== 'connect') throw e; await new Promise((r) => setTimeout(r, 300)); }
    }
    throw lastErr;
  }

  async callOnce(pathname, body) {
    const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    let res;
    try {
      res = await fetch(this.relayUrl + pathname, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.relaySecret,
          'X-Pop3-Host': this.host, 'X-Pop3-Port': String(this.port),
          'X-Pop3-User': b64(this.user), 'X-Pop3-Pass': b64(this.pass),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      const err = new Error('중계 서버에 연결하지 못했습니다: ' + ((e.cause && e.cause.message) || e.message));
      err.relay = 'unreachable';
      this.error = err;
      throw err;
    }
    let data = {};
    try { data = await res.json(); } catch { /* JSON이 아닌 응답 */ }
    if (res.ok && data.ok) return data;
    const err = new Error(data.error || `중계 서버 오류 (HTTP ${res.status})`);
    err.relay = res.status === 401 ? 'secret' : (data.stage || 'http');
    this.error = err;
    throw err;
  }

  async stat() { const d = await this.call('/pop3/verify'); return { count: d.count, size: d.size }; }
  async uidl() { return (await this.call('/pop3/uidl')).list; }

  async topMany(list, lines = 200) {
    const out = new Map();
    for (let i = 0; i < list.length; i += 20) {
      const d = await this.call('/pop3/top', { uidls: list.slice(i, i + 20).map((m) => m.uidl), lines });
      for (const m of d.messages || []) {
        const raw = Buffer.from(m.raw, 'base64').toString('binary').replace(/(^|\r\n)\.\./g, '$1.');
        out.set(m.uidl, Buffer.from(raw, 'binary'));
      }
    }
    return out;
  }

  async quit() { /* 유지되는 연결 없음 */ }
}

module.exports = { Pop3, RelayPop3 };
