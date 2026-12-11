// 수신 메일 처리: 하이웍스 받은편지함(POP3) 또는 Gmail 받은편지함(IMAP)을 읽어 회신·반송·문의를 반영
const { simpleParser } = require('mailparser');
const { Pop3, RelayPop3 } = require('./pop3');
const { db, getConfig, setSetting, getSetting, normalizeEmail, splitEmails } = require('../db');
const replySheet = require('./reply-sheet');   // 회신 · 문의 → 구글 시트("인입광고주 리스트") 자동 정리

db.exec(`
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uidl TEXT UNIQUE,
  from_email TEXT DEFAULT '',
  from_name TEXT DEFAULT '',
  subject TEXT DEFAULT '',
  received_at TEXT DEFAULT '',
  snippet TEXT DEFAULT '',
  kind TEXT DEFAULT 'other',        -- reply | bounce | inquiry | other
  send_id INTEGER,
  campaign_id INTEGER,
  company_name TEXT DEFAULT '',
  inquiry_id INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_inbox_kind ON inbox(kind);
CREATE TABLE IF NOT EXISTS inbox_seen (uidl TEXT PRIMARY KEY);
`);

const FIRST_RUN = 100;        // 최초 연결 시 최근 N통만 확인
const MAX_PER_RUN = 200;

// 수신 설정: 발송 경로(Brevo·Resend)와 별개로, 회신이 모이는 받은편지함을 읽는다.
//  - Gmail(기본): imap.gmail.com:993 (IMAP, 직접 접속). 하이웍스 contact@ → 이 Gmail로 자동 전달해 두면 회신이 여기 모인다.
//  - 하이웍스:     pop3s.hiworks.com:995 (POP3, 해외 서버에서는 중계 Worker 경유) — 보류
function receiveConfig() {
  const mc = require('./mailer').mailConfig();
  const p = String(getConfig('INBOX_PROVIDER') || '').trim().toLowerCase();
  const provider = p === 'hiworks' ? 'hiworks' : 'gmail';
  const gmail = provider === 'gmail';
  const user = gmail ? getConfig('GMAIL_USER') : (getConfig('POP3_USER') || getConfig('SMTP_USER'));
  const pass = gmail ? getConfig('GMAIL_APP_PASSWORD').replace(/\s+/g, '') : (getConfig('POP3_PASS') || getConfig('SMTP_PASS'));
  const poll = getConfig('INBOX_POLL_MINUTES') || getConfig('POP3_POLL_MINUTES');
  return {
    provider,
    host: gmail ? 'imap.gmail.com' : (getConfig('POP3_HOST') || 'pop3s.hiworks.com'),
    port: gmail ? 993 : Number(getConfig('POP3_PORT') || 995),
    user, pass,
    from: mc.from,
    replyTo: mc.replyTo,
    pollMinutes: poll === '' ? 5 : Number(poll),
    // 회신·반송·문의가 아닌 일반 메일도 수신함에 기록할지 (기본: 기록하지 않음)
    storeAll: String(getConfig('INBOX_STORE_ALL')).trim().toLowerCase() === 'true',
    configured: !!(user && pass),
    // 하이웍스 수신은 중계 서버(서울 Worker)를 거친다 (설정되어 있으면)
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
  if (/AUTH|Access denied|authentication|password|permission|denied/i.test(msg)) {
    return '수신 인증 실패: 하이웍스가 아이디/비밀번호를 거부했습니다. 로그인 아이디가 계정 전체 주소(예: hun1878@weplatform.kr)인지, 하이웍스 메일 > 환경설정에서 POP3/SMTP가 "사용"인지, '
      + '메일 전용 비밀번호를 쓰는 계정이면 그 비밀번호를 입력했는지 확인해 주세요. (서버 응답: ' + msg.slice(0, 140) + ')';
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|시간 초과|EAI_AGAIN/i.test(msg)) {
    return '수신 서버 연결 실패: 호스트/포트(pop3s.hiworks.com, 995)를 확인해 주세요. 하이웍스는 해외 IP 접속을 받지 않으므로, '
      + '해외 서버에서는 관리 > API 관리에 중계 서버 주소와 비밀키를 등록해야 합니다. (' + msg.slice(0, 120) + ')';
  }
  return msg;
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

// 자동 발송 메일(공지·뉴스레터·자동응답·알림 전용 주소)은 문의로 보지 않는다
function isAutomated(fromEmail, parsed) {
  const hdr = (n) => { const v = parsed.headers && parsed.headers.get(n); return v ? (typeof v === 'string' ? v : (v.text || '')) : ''; };
  const autoSubmitted = hdr('auto-submitted').trim();
  return /(^|[._-])(no-?reply|do-?not-?reply|noreply|mailer-daemon|postmaster|bounces?|notifications?)([._+-]|@)/i.test(fromEmail)
    || (autoSubmitted && !/^no$/i.test(autoSubmitted))
    || /bulk|junk|list/i.test(hdr('precedence'))
    || ['list', 'list-unsubscribe', 'list-id', 'x-autoreply', 'x-autorespond'].some((n) => parsed.headers && parsed.headers.has(n));
}

// 회신 본문 중 인용(원문) 앞부분만 — 우리 메일 하단의 "수신거부" 안내 문구가 인용돼 들어와도 오인하지 않게 한다
function replyHead(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*>/.test(line) || /^\s*-{2,}\s*$/.test(line) || /(wrote:|작성:|Original Message|원본 메시지|보낸 사람:|^\s*From:)/i.test(line)) break;
    out.push(line);
    if (out.join(' ').length > 300) break;
  }
  return out.join(' ').slice(0, 300);
}
const UNSUB_RE = /수신\s*거부|수신\s*거절|unsubscribe|그만\s*보내/i;

// 한 통 처리 → inbox 행 삽입, 회신/반송/문의를 반영
// opts.alsoOwn: 우리 쪽 주소로 취급할 추가 주소(보낸 사람 주소 등)
// opts.inquiryTo: 이 주소(공식 발송·문의 주소)로 온 일반 메일은 "문의"로 기록하고 고객 관리에 신규 건으로 등록
// opts.repliesOnly: 회신·반송·문의가 아닌 일반 메일은 저장하지 않음 (받은편지함의 다른 메일 제외)
function processMessage(uidl, parsed, ownAddress, opts = {}) {
  if (db.prepare('SELECT 1 FROM inbox WHERE uidl = ?').get(uidl)) return 'duplicate';   // 이미 처리한 메일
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
    if (s && (UNSUB_RE.test(subject) || UNSUB_RE.test(replyHead(text)))) {
      // "수신거부" 회신 · 메일 앱의 수신거부 버튼(List-Unsubscribe mailto) → 거절 처리 + 영업정지 리스트 자동 등록
      kind = 'reply';
      sendId = s.id; campaignId = s.campaign_id; company = s.company_name;
      db.prepare("UPDATE sends SET reply_status = CASE WHEN reply_status IN ('미응답', '회신') THEN '거절' ELSE reply_status END, reply_memo = ?, replied_at = COALESCE(replied_at, ?), unsubscribed_at = COALESCE(unsubscribed_at, ?) WHERE id = ?")
        .run('자동 반영: 수신거부(회신)', received, received, s.id);
      require('./webhooks').blockEmail(replyFrom, '수신거부(회신)', company);
    } else if (s) {
      kind = 'reply';
      sendId = s.id; campaignId = s.campaign_id; company = s.company_name;
      if (s.reply_status === '미응답') {
        db.prepare("UPDATE sends SET reply_status = '회신', reply_memo = ?, replied_at = ? WHERE id = ?")
          .run(('자동 반영: ' + subject).slice(0, 200), received, s.id);
      }
      const r = db.prepare("INSERT INTO inquiries(type, company, name, email, industry, message, source, status) VALUES ('회신', ?, ?, ?, ?, ?, 'mail', '신규')")
        .run(company || fromName, fromName, replyFrom, s.industry || '', `[${subject}]\n${snippet}`);
      inquiryId = Number(r.lastInsertRowid);
      // 구글 시트 대기열에 추가 (기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용 추출) — 실패해도 수신 처리는 계속
      try { replySheet.queueReply({ uidl, kind: 'reply', text, subject, fromName, fromEmail: replyFrom, received, send: s }); }
      catch (e) { console.error('[reply-sheet] 대기열 추가 실패', e.message); }
    }
  }

  // 회신·반송이 아닌 메일: 공식 주소(contact@)로 온 사람의 메일은 문의로 기록한다
  if (kind === 'other' && opts.inquiryTo && fromEmail && !ownSet.has(fromEmail) && !isAutomated(fromEmail, parsed)) {
    const rcpts = [...addrs(parsed.to), ...addrs(parsed.cc), ...headerEmails(parsed, 'delivered-to'), ...headerEmails(parsed, 'x-original-to')];
    if (rcpts.includes(opts.inquiryTo)) {
      kind = 'inquiry';
      const r = db.prepare("INSERT INTO inquiries(type, company, name, email, industry, message, source, status) VALUES ('문의', ?, ?, ?, '', ?, 'mail', '신규')")
        .run(fromName, fromName, fromEmail, `[${subject}]\n${snippet}`);
      inquiryId = Number(r.lastInsertRowid);
      // 문의 메일도 시트에 올릴지는 설정(REPLY_SHEET_KINDS에 inquiry 포함)으로 정한다
      try { replySheet.queueReply({ uidl, kind: 'inquiry', text, subject, fromName, fromEmail, received, send: null }); }
      catch (e) { console.error('[reply-sheet] 대기열 추가 실패', e.message); }
    }
  }
  if (kind === 'other' && opts.repliesOnly) return 'ignored';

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

const notConfiguredMessage = (cfg) => cfg.provider === 'hiworks'
  ? '하이웍스 수신 계정이 설정되지 않았습니다. 관리 > API 관리에서 하이웍스 로그인 아이디와 비밀번호를 등록해 주세요.'
  : '수신용 Gmail 계정이 설정되지 않았습니다. 관리 > API 관리에서 Gmail 계정과 16자리 앱 비밀번호를 등록해 주세요.';

// 처리 옵션: 우리 주소(수신 계정·공식 발송 주소·회신 주소)와 문의 수신 주소
function processOptions(cfg) {
  const own = normalizeEmail(cfg.user);
  const publicAddr = normalizeEmail(cfg.from || cfg.user);
  const also = Array.from(new Set([publicAddr, normalizeEmail(cfg.replyTo)].filter((a) => a && a !== own)));
  return {
    own,
    opts: {
      alsoOwn: also,
      inquiryTo: publicAddr || own,
      // 기본: 발송한 업체의 회신·반송과 공식 주소로 온 문의만 기록. "기타 메일도 기록"을 켠 경우에만 나머지 메일을 남긴다
      repliesOnly: !cfg.storeAll,
    },
  };
}

function tally(result, kind) {
  result.fetched++;
  if (kind === 'reply') result.replies++;
  else if (kind === 'bounce') result.bounces++;
  else if (kind === 'inquiry') result.inquiries++;
  else if (kind === 'ignored' || kind === 'duplicate') result.ignored++;
  else result.others++;
}
const summary = (label, result) => `정상 · ${label} ${result.total}통 중 새 메일 ${result.fetched}통 (회신 ${result.replies}, 문의 ${result.inquiries}, 반송 ${result.bounces})`;

// ---------- Gmail (IMAP) ----------
async function verifyGmail(cfg) {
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

async function fetchGmail(cfg, result) {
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
      const { own, opts } = processOptions(cfg);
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
            tally(result, processMessage(`gmail:${validity}:${m.uid}`, parsed, own, opts));
          } catch (e) {
            console.error('[inbox] 메일 처리 실패', m.uid, e.message);
          }
          if (m.uid > lastUid) lastUid = m.uid;
        }
      }
      // 바뀌었을 때만 쓴다 — 그대로인 값을 5분마다 다시 쓰면 DB가 바뀐 것으로 보고 스냅샷(DB 전체)을 매번 올려 Render 전송량을 다 쓴다
      const nextState = JSON.stringify({ user: cfg.user, uidValidity: validity, lastUid });
      if (getSetting('GMAIL_IMAP_STATE', '') !== nextState) setSetting('GMAIL_IMAP_STATE', nextState);
    } finally {
      lock.release();
    }
    await client.logout();
    return summary('Gmail 받은편지함', result);
  } catch (e) {
    try { client.close(); } catch { /* noop */ }
    throw new Error(explainImapError(e));
  }
}

// ---------- 하이웍스 (POP3) ----------
async function verifyHiworks(cfg) {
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

async function fetchHiworks(cfg, result) {
  const client = makeClient(cfg);
  try {
    await client.connect();
    await client.login(cfg.user, cfg.pass);
    const list = await client.uidl();
    result.total = list.length;
    const seen = new Set(db.prepare('SELECT uidl FROM inbox_seen').all().map((r) => r.uidl));
    const markSeen = db.prepare('INSERT OR IGNORE INTO inbox_seen(uidl) VALUES (?)');
    let fresh = list.filter((m) => !seen.has(m.uidl));
    if (seen.size === 0 && fresh.length > FIRST_RUN) {
      // 최초 연결: 오래된 메일은 읽지 않고 건너뜀
      const old = fresh.slice(0, fresh.length - FIRST_RUN);
      db.prepare('BEGIN').run();
      for (const m of old) markSeen.run(m.uidl);
      db.prepare('COMMIT').run();
      result.skippedOld = old.length;
      fresh = fresh.slice(-FIRST_RUN);
    }
    fresh = fresh.slice(-MAX_PER_RUN);
    const { own, opts } = processOptions(cfg);
    for (let i = 0; i < fresh.length; i += 20) {
      const chunk = fresh.slice(i, i + 20);
      const raws = await client.topMany(chunk, 200);     // 연결·인증 오류는 여기서 중단
      for (const m of chunk) {
        const raw = raws.get(m.uidl);
        if (raw) {
          try {
            const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextLinks: true });
            tally(result, processMessage(m.uidl, parsed, own, opts));
          } catch (e) {
            console.error('[inbox] 메일 처리 실패', m.uidl, e.message);
          }
        }
        markSeen.run(m.uidl);
      }
    }
    await client.quit();
    return summary('받은편지함', result);
  } catch (e) {
    try { if (client.socket) client.socket.destroy(); } catch { /* noop */ }
    throw new Error(explainPop3Error(e));
  }
}

// 로그인만 확인 (API 관리 > 수신 연결 테스트)
async function verifyInbox() {
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error(notConfiguredMessage(cfg));
  return cfg.provider === 'gmail' ? verifyGmail(cfg) : verifyHiworks(cfg);
}

let running = false;
async function fetchInbox() {
  if (running) return { skipped: true, message: '이미 수신 확인이 진행 중입니다.' };
  const cfg = receiveConfig();
  if (!cfg.configured) throw new Error(notConfiguredMessage(cfg));
  running = true;
  const result = { total: 0, fetched: 0, replies: 0, bounces: 0, inquiries: 0, others: 0, ignored: 0, skippedOld: 0 };
  try {
    const message = cfg.provider === 'gmail' ? await fetchGmail(cfg, result) : await fetchHiworks(cfg, result);
    require('./persist').quiet(() => { setSetting('INBOX_LAST_CHECK', toLocal(new Date())); setSetting('INBOX_LAST_RESULT', message); });
    replySheet.flushSoon();                        // 새로 쌓인 회신 · 문의를 구글 시트로 전송 (백그라운드)
    return result;
  } catch (e) {
    require('./persist').quiet(() => { setSetting('INBOX_LAST_CHECK', toLocal(new Date())); setSetting('INBOX_LAST_RESULT', '실패 · ' + e.message); });
    throw e;
  } finally {
    running = false;
  }
}

function inboxStatus() {
  const cfg = receiveConfig();
  return {
    provider: cfg.provider,
    mode: cfg.provider === 'gmail' ? 'direct' : (cfg.relayUrl && cfg.relaySecret ? 'relay' : 'direct'),
    host: cfg.host, port: cfg.port, user: cfg.user, configured: cfg.configured, pollMinutes: cfg.pollMinutes, storeAll: cfg.storeAll,
    inquiryTo: normalizeEmail(cfg.from || cfg.user),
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
