// 수신 메일 처리: Gmail 받은편지함(IMAP)을 읽어 회신·반송을 발송내역에 반영
const { simpleParser } = require('mailparser');
const { db, getConfig, setSetting, getSetting, normalizeEmail, splitEmails } = require('../db');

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
`);

const FIRST_RUN = 100;        // 최초 연결 시 최근 N통만 확인
const MAX_PER_RUN = 200;

// 수신 설정: 발송과 같은 Gmail 계정의 받은편지함 (imap.gmail.com:993)
function receiveConfig() {
  const smtp = require('./mailer').smtpConfig();
  const poll = getConfig('INBOX_POLL_MINUTES') || getConfig('POP3_POLL_MINUTES');
  return {
    provider: 'gmail',
    host: 'imap.gmail.com',
    port: 993,
    user: smtp.user,
    pass: smtp.pass,
    from: smtp.from,
    pollMinutes: poll === '' ? 5 : Number(poll),
    // 회신·반송이 아닌 일반 메일도 수신함에 기록할지 (기본: 기록하지 않음)
    storeAll: String(getConfig('INBOX_STORE_ALL')).trim().toLowerCase() === 'true',
    configured: !!(smtp.user && smtp.pass),
  };
}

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

function toLocal(d) {
  const t = d instanceof Date && !isNaN(d) ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())} ${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}`;
}

function isBounce(fromEmail, subject) {
  return /mailer-daemon|postmaster|mail delivery/i.test(fromEmail)
    || /undeliver|delivery status notification|returned mail|failure notice|delivery failure|반송|배달되지|전송 실패|발송 실패/i.test(subject || '');
}

// 헤더 값(문자열 또는 mailparser 구조체)에서 이메일 주소만 뽑는다
function headerEmails(parsed, name) {
  const v = parsed.headers && parsed.headers.get(name);
  if (!v) return [];
  const text = typeof v === 'string' ? v : (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : (x && x.text) || '')).join(' ') : (v.text || JSON.stringify(v)));
  return splitEmails(text);
}

// 한 통 처리 → inbox 행 삽입, 회신/반송을 발송내역에 반영
// opts.alsoOwn: 우리 쪽 주소로 취급할 추가 주소(보낸 사람 주소 등)
// opts.onlyAddressedTo: 회신·반송이 아닌 일반 메일은 이 주소로 온 것만 저장
// opts.repliesOnly: 회신·반송이 아닌 일반 메일은 저장하지 않음 (받은편지함의 다른 메일 제외)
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
    // 우리가 보낸 메일과 무관한 반송 알림은 기록하지 않음
    if (!sendId && opts.repliesOnly) return 'ignored';
  } else {
    // 회신 판별 (위에서부터 먼저 맞는 것 사용)
    //  1) 우리가 보낸 메일의 Message-ID가 In-Reply-To/References에 들어 있음 — 다른 주소·다른 사람이 답장해도 인식
    //  2) 보낸 사람 주소가 발송 대상 — contact@ 등에서 전달(포워딩)되며 From이 바뀐 경우를 위해
    //     Reply-To, X-Original-From, Resent-From 등에 남은 원래 보낸 사람 주소도 후보로 본다
    let s = null;
    const refs = [parsed.inReplyTo, ...[].concat(parsed.references || [])].filter(Boolean).map((x) => String(x).trim());
    if (refs.length) {
      const byRef = db.prepare("SELECT * FROM sends WHERE message_id = ? AND status = 'sent' LIMIT 1");
      for (const r of refs) { const hit = byRef.get(r); if (hit) { s = hit; break; } }
    }
    let replyFrom = fromEmail;
    if (!s) {
      const candidates = [fromEmail, ...addrs(parsed.replyTo),
        ...['x-original-from', 'x-original-sender', 'x-forwarded-for', 'x-forwarded-from', 'resent-from', 'x-beenthere'].flatMap((h) => headerEmails(parsed, h))]
        .filter((a) => a && !ownSet.has(a));
      for (const a of Array.from(new Set(candidates))) {
        const hit = findSend.get(a);
        // 우리가 보낸 뒤에 온 메일만 회신으로 인정
        if (hit && (!hit.sent_at || received >= hit.sent_at)) { s = hit; replyFrom = a; break; }
      }
    }
    if (s) {
      kind = 'reply';
      sendId = s.id; campaignId = s.campaign_id; company = s.company_name;
      if (s.reply_status === '미응답') {
        db.prepare("UPDATE sends SET reply_status = '회신', reply_memo = ?, replied_at = ? WHERE id = ?")
          .run(('자동 반영: ' + subject).slice(0, 200), received, s.id);
      }
      const r = db.prepare("INSERT INTO inquiries(type, company, name, email, industry, message, source, status) VALUES ('회신', ?, ?, ?, ?, ?, 'mail', '신규')")
        .run(company || fromName, fromName, replyFrom, s.industry || '', `[${subject}]\n${snippet}`);
      inquiryId = Number(r.lastInsertRowid);
    }
  }

  if (kind === 'other') {
    if (opts.repliesOnly) return 'ignored';
    if (opts.onlyAddressedTo) {
      const rcpts = [...addrs(parsed.to), ...addrs(parsed.cc)];
      if (!rcpts.includes(opts.onlyAddressedTo)) return 'ignored';
    }
  }

  db.prepare(`INSERT OR IGNORE INTO inbox(uidl, from_email, from_name, subject, received_at, snippet, kind, send_id, campaign_id, company_name, inquiry_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(uidl, fromEmail, fromName, subject, received, snippet, kind, sendId, campaignId, company, inquiryId);
  return kind;
}

function gmailClient(cfg) {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: cfg.host, port: cfg.port, secure: true,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false, socketTimeout: 60000, greetingTimeout: 20000,
  });
  client.on('error', () => { /* 연결 오류는 호출부에서 처리 */ });
  return client;
}

// 로그인만 확인 (API 관리 > 수신 연결 테스트)
async function verifyInbox() {
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error('Gmail 계정이 설정되지 않았습니다. 관리 > API 관리에서 Gmail 계정과 앱 비밀번호를 등록해 주세요.');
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

let running = false;
async function fetchInbox() {
  if (running) return { skipped: true, message: '이미 수신 확인이 진행 중입니다.' };
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error('Gmail 계정이 설정되지 않았습니다. 관리 > API 관리에서 Gmail 계정과 앱 비밀번호를 등록해 주세요.');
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
      const fromAddr = normalizeEmail(cfg.from || cfg.user);
      // 기본: 발송한 업체의 회신·반송만 기록. "기타 메일도 기록"을 켠 경우에만 나머지 메일을 남긴다
      const opts = { alsoOwn: fromAddr && fromAddr !== own ? [fromAddr] : [], repliesOnly: !cfg.storeAll };
      let lastUid = known ? Number(state.lastUid) : 0;

      if (result.total > 0) {
        // 최초 연결은 최근 N통(순번 기준), 이후에는 마지막으로 본 UID 다음부터
        const range = known ? `${lastUid + 1}:*` : `${Math.max(1, result.total - FIRST_RUN + 1)}:*`;
        if (!known) result.skippedOld = Math.max(0, result.total - FIRST_RUN);
        const batch = [];
        for await (const msg of client.fetch(range, { uid: true, source: { start: 0, maxLength: 32768 } }, { uid: known })) {
          if (known && msg.uid <= lastUid) continue;       // "N:*"는 새 메일이 없어도 마지막 1통을 돌려준다
          batch.push({ uid: msg.uid, source: msg.source });
          if (batch.length >= MAX_PER_RUN) break;
        }
        for (const m of batch) {
          try {
            const parsed = await simpleParser(m.source, { skipImageLinks: true, skipTextLinks: true });
            const kind = processMessage(`gmail:${validity}:${m.uid}`, parsed, own, opts);
            result.fetched++;
            if (kind === 'reply') result.replies++; else if (kind === 'bounce') result.bounces++;
            else if (kind === 'ignored') result.ignored++; else result.others++;
          } catch (e) {
            console.error('[inbox] 메일 처리 실패', m.uid, e.message);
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

function inboxStatus() {
  const cfg = receiveConfig();
  return {
    provider: 'gmail', mode: 'direct',
    host: cfg.host, port: cfg.port, user: cfg.user, configured: cfg.configured, pollMinutes: cfg.pollMinutes, storeAll: cfg.storeAll,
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

module.exports = { fetchInbox, verifyInbox, verifyPop3: verifyInbox, inboxStatus, receiveConfig, startPolling, processMessage };
