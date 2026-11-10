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

  async quit() {
    try { await this.cmd('QUIT'); } catch { /* noop */ }
    try { this.socket.end(); } catch { /* noop */ }
  }
}

module.exports = { Pop3 };
