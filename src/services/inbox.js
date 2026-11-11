// 수신 메일 처리: hiworks POP3로 받은 편지함을 읽어 회신·반송을 발송내역에 반영
const { simpleParser } = require('mailparser');
const { db, getConfig, setSetting, getSetting, normalizeEmail, splitEmails } = require('../db');
const { Pop3, RelayPop3 } = require('./pop3');

db.exec(`
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uidl TEXT UNIQUE,
  from_email TEXT DEFAULT '',
  from_name TEXT DEFAULT '',
  subject TEXT DEFAULT '',
  received_at TEXT DEFAULT '',
  snippet TEXT DEFAULT '',
  kind TEXT DEFAULT 'other',        -- reply | bounce | other
  send_id INTEGER,
  campaign_id INTEGER,
  company_name TEXT DEFAULT '',
  inquiry_id INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_inbox_kind ON inbox(kind);
CREATE TABLE IF NOT EXISTS inbox_seen (uidl TEXT PRIMARY KEY);
`);

const FIRST_RUN_KEEP = 100;   // 최초 연결 시 최근 N통만 읽고 그 이전 메일은 건너뜀
const MAX_PER_RUN = 200;

function receiveConfig() {
  // 활성 계정이 Gmail이면 Gmail 받은편지함(IMAP, imap.gmail.com:993), 하이웍스면 기존 POP3 설정을 사용
  const smtp = require('./mailer').smtpConfig();
  const gmail = smtp.provider === 'gmail';
  const user = gmail ? smtp.user : (getConfig('POP3_USER') || getConfig('SMTP_USER'));
  const pass = gmail ? smtp.pass : (getConfig('POP3_PASS') || getConfig('SMTP_PASS'));
  const poll = getConfig('POP3_POLL_MINUTES');
  return {
    provider: smtp.provider,
    host: gmail ? 'imap.gmail.com' : (getConfig('POP3_HOST') || 'pop3s.hiworks.com'),
    port: gmail ? 993 : Number(getConfig('POP3_PORT') || 995),
    user, pass,
    pollMinutes: poll === '' ? 5 : Number(poll),
    configured: !!(user && pass),
    // 발송과 같은 중계 서버를 사용 (설정되어 있으면 Worker 경유)
    relayUrl: getConfig('MAIL_RELAY_URL').replace(/\/+$/, ''),
    relaySecret: getConfig('MAIL_RELAY_SECRET'),
  };
}

function makeClient(cfg, timeout) {
  if (cfg.relayUrl && cfg.relaySecret) return new RelayPop3({ host: cfg.host, port: cfg.port, relayUrl: cfg.relayUrl, relaySecret: cfg.relaySecret });
  return new Pop3({ host: cfg.host, port: cfg.port, ...(timeout ? { timeout } : {}) });
}

function explainPop3Error(e) {
  const msg = String((e && e.message) || e);
  if (e && e.relay === 'unreachable') return msg + ' — 관리 > API 관리의 중계 서버 주소(MAIL_RELAY_URL)를 확인해 주세요.';
  if (e && e.relay === 'secret') return '중계 서버 인증 실패: 사이트의 중계 비밀키(MAIL_RELAY_SECRET)가 Cloudflare Worker의 RELAY_SECRET과 다릅니다.';
  if (e && e.relay === 'connect') return '중계 서버가 하이웍스 수신 서버에 연결하지 못했습니다: ' + msg.slice(0, 160);
  if (e && e.relay === 'request') return '수신 요청 오류: ' + msg.slice(0, 200) + ' (중계 Worker가 최신 버전으로 배포되었는지 확인해 주세요)';
  if (/not enabled for POP|POP access|SYS\/PERM/i.test(msg)) {
    return '수신 실패: 이 Gmail 계정은 POP 사용이 꺼져 있습니다. Gmail 설정 > 전달 및 POP/IMAP > "POP 다운로드"에서 "모든 메일에 POP 사용"을 켜고 저장해 주세요. (서버 응답: ' + msg.slice(0, 140) + ')';
  }
  if (/Username and password not accepted|Application-specific password|BadCredentials/i.test(msg)) {
    return '수신 인증 실패: Gmail이 계정/비밀번호를 거부했습니다. 16자리 앱 비밀번호와 2단계 인증, 그리고 Gmail 설정의 POP 사용 여부를 확인해 주세요. (서버 응답: ' + msg.slice(0, 140) + ')';
  }
  if (/AUTH|Access denied|authentication|password|permission/i.test(msg)) {
    return '수신 인증 실패: 하이웍스가 아이디/비밀번호를 거부했습니다. 하이웍스 메일 > 환경설정에서 POP3/SMTP를 "사용"으로 켜고, '
      + 'OTP 로그인을 쓰는 계정은 "메일 전용 비밀번호"를 발급해 입력해 주세요. (서버 응답: ' + msg.slice(0, 140) + ')';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|시간 초과|EAI_AGAIN/i.test(msg)) {
    return '수신 서버 연결 실패: 호스트/포트(pop3s.hiworks.com, 995)를 확인해 주세요. 하이웍스는 해외 IP 접속을 받지 않으므로, '
      + '해외 서버에서는 관리 > API 관리에 중계 서버 주소와 비밀키를 등록해야 합니다. (' + msg.slice(0, 120) + ')';
  }
  return msg;
}

function toLocal(d) {
  const t = d instanceof Date && !isNaN(d) ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}

function isBounce(fromEmail, subject) {
  return /mailer-daemon|postmaster|mail delivery/i.test(fromEmail)
    || /undeliver|delivery status notification|returned mail|failure notice|delivery failure|반송|배달되지|전송 실패|발송 실패/i.test(subject || '');
}

// 한 통 처리 → inbox 행 삽입, 회신/반송을 발송내역에 반영
// opts.alsoOwn: 우리 쪽 주소로 취급할 추가 주소(공식 발송 주소 등)
// opts.onlyAddressedTo: 회신·반송이 아닌 일반 메일은 이 주소로 온 것만 저장 (개인 메일함을 읽을 때 사적인 메일 제외)
function processMessage(uidl, parsed, ownAddress, opts = {}) {
  const ownSet = new Set([ownAddress, ...(opts.alsoOwn || [])].filter(Boolean));
  const addrs = (field) => [].concat(field || []).flatMap((f) => (f.value || []).map((v) => normalizeEmail(v.address || '')));
  const fromObj = (parsed.from && parsed.from.value && parsed.from.value[0]) || {};
  const fromEmail = normalizeEmail(fromObj.address || '');
  const fromName = fromObj.name || '';
  const subject = (parsed.subject || '').slice(0, 300);
  const text = (parsed.text || (parsed.html ? String(parsed.html).replace(/<[^>]+>/g, ' ') : '') || '').trim();
  const snippet = text.replace(/\s+/g, ' ').slice(0, 500);
  const received = toLocal(parsed.date);

  let kind = 'other', sendId = null, campaignId = null, company = '', inquiryId = null;
  const findSend = db.prepare("SELECT * FROM sends WHERE email = ? AND status = 'sent' ORDER BY id DESC LIMIT 1");

  if (isBounce(fromEmail, subject)) {
    kind = 'bounce';
    // 반송 본문에 적힌 수신자 주소 중 우리가 보낸 주소를 찾아 실패 처리
    for (const addr of splitEmails(text + ' ' + subject)) {
      if (ownSet.has(addr)) continue;
      const s = findSend.get(addr);
      if (!s) continue;
      sendId = s.id; campaignId = s.campaign_id; company = s.company_name;
      db.prepare("UPDATE sends SET status = 'failed', error = ? WHERE id = ?").run('반송: ' + subject.slice(0, 120), s.id);
      db.prepare('UPDATE campaigns SET sent = MAX(sent - 1, 0), failed = failed + 1 WHERE id = ?').run(s.campaign_id);
      break;
    }
  } else if (fromEmail && !ownSet.has(fromEmail)) {
    const s = findSend.get(fromEmail);
    // 우리가 보낸 뒤에 온 메일만 회신으로 인정
    if (s && (!s.sent_at || received >= s.sent_at)) {
      kind = 'reply';
      sendId = s.id; campaignId = s.campaign_id; company = s.company_name;
      if (s.reply_status === '미응답') {
        db.prepare("UPDATE sends SET reply_status = '회신', reply_memo = ?, replied_at = ? WHERE id = ?")
          .run(('자동 반영: ' + subject).slice(0, 200), received, s.id);
      }
      const r = db.prepare("INSERT INTO inquiries(type, company, name, email, industry, message, source, status) VALUES ('회신', ?, ?, ?, ?, ?, 'mail', '신규')")
        .run(company || fromName, fromName, fromEmail, s.industry || '', `[${subject}]\n${snippet}`);
      inquiryId = Number(r.lastInsertRowid);
    }
  }

  if (kind === 'other' && opts.onlyAddressedTo) {
    const rcpts = [...addrs(parsed.to), ...addrs(parsed.cc)];
    if (!rcpts.includes(opts.onlyAddressedTo)) return 'ignored';
  }

  db.prepare(`INSERT OR IGNORE INTO inbox(uidl, from_email, from_name, subject, received_at, snippet, kind, send_id, campaign_id, company_name, inquiry_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(uidl, fromEmail, fromName, subject, received, snippet, kind, sendId, campaignId, company, inquiryId);
  return kind;
}

// ---------------------------------------------------------------------------
// Gmail 수신 (IMAP) — Gmail은 IMAP이 기본으로 켜져 있고 해외 서버에서도 직접 접속된다
// ---------------------------------------------------------------------------
const GMAIL_FIRST_RUN = 100;      // 최초 연결 시 최근 N통만 확인
const GMAIL_MAX_PER_RUN = 200;

function explainImapError(e) {
  const msg = String((e && (e.responseText || e.message)) || e);
  if ((e && e.authenticationFailed) || /Invalid credentials|AUTHENTICATIONFAILED|Application-specific password/i.test(msg)) {
    return '수신 인증 실패: Gmail이 계정/비밀번호를 거부했습니다. 16자리 앱 비밀번호와 2단계 인증을 확인해 주세요. (서버 응답: ' + msg.slice(0, 140) + ')';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|EAI_AGAIN/i.test(msg)) {
    return 'Gmail 수신 서버(imap.gmail.com:993) 연결 실패: ' + msg.slice(0, 140);
  }
  return 'Gmail 수신 오류: ' + msg.slice(0, 200);
}

function gmailClient(cfg) {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: 'imap.gmail.com', port: 993, secure: true,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false, socketTimeout: 60000, greetingTimeout: 20000,
  });
  client.on('error', () => { /* 연결 오류는 호출부에서 처리 */ });
  return client;
}

async function verifyGmailInbox(cfg) {
  const client = gmailClient(cfg);
  try {
    await client.connect();
    const st = await client.status('INBOX', { messages: true });
    await client.logout();
    return { count: st.messages || 0, size: 0 };
  } catch (e) {
    try { client.close(); } catch { /* noop */ }
    throw new Error(explainImapError(e));
  }
}

async function fetchGmailInbox(cfg) {
  running = true;
  const result = { total: 0, fetched: 0, replies: 0, bounces: 0, others: 0, ignored: 0, skippedOld: 0 };
  const client = gmailClient(cfg);
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mb = client.mailbox;
      result.total = mb.exists || 0;
      const validity = String(mb.uidValidity || '');
      let state = {};
      try { state = JSON.parse(getSetting('GMAIL_IMAP_STATE', '{}')) || {}; } catch { state = {}; }
      const known = state.user === cfg.user && state.uidValidity === validity && Number(state.lastUid) > 0;
      const own = normalizeEmail(cfg.user);
      const publicAddr = normalizeEmail(getConfig('MAIL_FROM') || cfg.user);
      const opts = publicAddr && publicAddr !== own ? { alsoOwn: [publicAddr], onlyAddressedTo: publicAddr } : {};
      let lastUid = known ? Number(state.lastUid) : 0;

      if (result.total > 0) {
        // 최초 연결은 최근 N통(순번 기준), 이후에는 마지막으로 본 UID 다음부터
        const range = known ? `${lastUid + 1}:*` : `${Math.max(1, result.total - GMAIL_FIRST_RUN + 1)}:*`;
        if (!known) result.skippedOld = Math.max(0, result.total - GMAIL_FIRST_RUN);
        const batch = [];
        for await (const msg of client.fetch(range, { uid: true, source: { start: 0, maxLength: 32768 } }, { uid: known })) {
          if (known && msg.uid <= lastUid) continue;       // "N:*"는 새 메일이 없어도 마지막 1통을 돌려준다
          batch.push({ uid: msg.uid, source: msg.source });
          if (batch.length >= GMAIL_MAX_PER_RUN) break;
        }
        for (const m of batch) {
          try {
            const parsed = await simpleParser(m.source, { skipImageLinks: true, skipTextLinks: true });
            const kind = processMessage(`gmail:${validity}:${m.uid}`, parsed, own, opts);
            result.fetched++;
            if (kind === 'reply') result.replies++; else if (kind === 'bounce') result.bounces++;
            else if (kind === 'ignored') result.ignored++; else result.others++;
          } catch (e) {
            console.error('[inbox] Gmail 메일 처리 실패', m.uid, e.message);
          }
          if (m.uid > lastUid) lastUid = m.uid;
        }
      }
      setSetting('GMAIL_IMAP_STATE', JSON.stringify({ user: cfg.user, uidValidity: validity, lastUid }));
    } finally {
      lock.release();
    }
    await client.logout();
    setSetting('INBOX_LAST_CHECK', toLocal(new Date()));
    setSetting('INBOX_LAST_RESULT', `정상 · Gmail 받은편지함 ${result.total}통 중 새 메일 ${result.fetched}통 (회신 ${result.replies}, 반송 ${result.bounces})`);
    return result;
  } catch (e) {
    try { client.close(); } catch { /* noop */ }
    const msg = explainImapError(e);
    setSetting('INBOX_LAST_CHECK', toLocal(new Date()));
    setSetting('INBOX_LAST_RESULT', '실패 · ' + msg);
    throw new Error(msg);
  } finally {
    running = false;
  }
}

let running = false;
async function fetchInbox() {
  if (running) return { skipped: true, message: '이미 수신 확인이 진행 중입니다.' };
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error('수신 계정이 설정되지 않았습니다. 관리 > API 관리에서 계정/비밀번호를 등록해 주세요.');
  if (cfg.provider === 'gmail') return fetchGmailInbox(cfg);
  running = true;
  const client = makeClient(cfg);
  const result = { total: 0, fetched: 0, replies: 0, bounces: 0, others: 0, ignored: 0, skippedOld: 0 };
  try {
    await client.connect();
    await client.login(cfg.user, cfg.pass);
    const list = await client.uidl();
    result.total = list.length;
    const seen = new Set(db.prepare('SELECT uidl FROM inbox_seen').all().map((r) => r.uidl));
    const markSeen = db.prepare('INSERT OR IGNORE INTO inbox_seen(uidl) VALUES (?)');
    let fresh = list.filter((m) => !seen.has(m.uidl));
    if (seen.size === 0 && fresh.length > FIRST_RUN_KEEP) {
      // 최초 연결: 오래된 메일은 읽지 않고 건너뜀
      const old = fresh.slice(0, fresh.length - FIRST_RUN_KEEP);
      db.prepare('BEGIN').run();
      for (const m of old) markSeen.run(m.uidl);
      db.prepare('COMMIT').run();
      result.skippedOld = old.length;
      fresh = fresh.slice(-FIRST_RUN_KEEP);
    }
    fresh = fresh.slice(-MAX_PER_RUN);
    const own = normalizeEmail(cfg.user);
    // 로그인 계정(개인 메일함)과 공식 발송 주소가 다르면, 회신·반송 외에는 공식 주소로 온 메일만 저장
    const publicAddr = normalizeEmail(getConfig('MAIL_FROM') || cfg.user);
    const opts = publicAddr && publicAddr !== own ? { alsoOwn: [publicAddr], onlyAddressedTo: publicAddr } : {};
    for (let i = 0; i < fresh.length; i += 20) {
      const chunk = fresh.slice(i, i + 20);
      const raws = await client.topMany(chunk, 200);     // 연결·인증 오류는 여기서 중단
      for (const m of chunk) {
        const raw = raws.get(m.uidl);
        if (raw) {
          try {
            const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextLinks: true });
            const kind = processMessage(m.uidl, parsed, own, opts);
            result.fetched++;
            if (kind === 'reply') result.replies++; else if (kind === 'bounce') result.bounces++;
            else if (kind === 'ignored') result.ignored++; else result.others++;
          } catch (e) {
            console.error('[inbox] 메일 처리 실패', m.uidl, e.message);
          }
        }
        markSeen.run(m.uidl);
      }
    }
    await client.quit();
    setSetting('INBOX_LAST_CHECK', toLocal(new Date()));
    setSetting('INBOX_LAST_RESULT', `정상 · 받은편지함 ${result.total}통 중 새 메일 ${result.fetched}통 (회신 ${result.replies}, 반송 ${result.bounces})`);
    return result;
  } catch (e) {
    try { if (client.socket) client.socket.destroy(); } catch { /* noop */ }
    const msg = explainPop3Error(e);
    setSetting('INBOX_LAST_CHECK', toLocal(new Date()));
    setSetting('INBOX_LAST_RESULT', '실패 · ' + msg);
    throw new Error(msg);
  } finally {
    running = false;
  }
}

// 로그인만 확인 (API 관리 > 연결 테스트)
async function verifyPop3() {
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error('수신 계정이 설정되지 않았습니다.');
  if (cfg.provider === 'gmail') return verifyGmailInbox(cfg);
  const client = makeClient(cfg, 15000);
  try {
    await client.connect();
    await client.login(cfg.user, cfg.pass);
    const st = await client.stat();
    await client.quit();
    return st;
  } catch (e) {
    try { if (client.socket) client.socket.destroy(); } catch { /* noop */ }
    throw new Error(explainPop3Error(e));
  }
}

function inboxStatus() {
  const cfg = receiveConfig();
  return {
    provider: cfg.provider,
    host: cfg.host, port: cfg.port, user: cfg.user, configured: cfg.configured, pollMinutes: cfg.pollMinutes,
    mode: cfg.provider === 'gmail' ? 'direct' : (cfg.relayUrl && cfg.relaySecret ? 'relay' : 'direct'),
    lastCheck: getSetting('INBOX_LAST_CHECK', ''), lastResult: getSetting('INBOX_LAST_RESULT', ''),
  };
}

// 주기적 자동 수신 (설정된 분 간격, 0이면 끔)
function startPolling() {
  // 같은 계정/비밀번호로 인증이 거부되면 설정이 바뀔 때까지 자동 재시도하지 않음 (계정 잠금 방지)
  let authFailedKey = '';
  const tick = async () => {
    const cfg = receiveConfig();
    const wait = Math.max(1, cfg.pollMinutes || 5) * 60 * 1000;
    const key = cfg.user + '\n' + cfg.pass;
    if (cfg.configured && cfg.pollMinutes > 0 && key !== authFailedKey) {
      try { await fetchInbox(); authFailedKey = ''; }
      catch (e) {
        if (/인증 실패/.test(e.message)) authFailedKey = key;
        console.error('[inbox]', String(e.message).slice(0, 160));
      }
    }
    const t = setTimeout(tick, wait);
    if (t.unref) t.unref();
  };
  const first = setTimeout(tick, 20 * 1000);
  if (first.unref) first.unref();
}

module.exports = { fetchInbox, verifyPop3, inboxStatus, receiveConfig, startPolling, processMessage };
