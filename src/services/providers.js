// 발송 서비스(Brevo · Resend) HTTPS API 클라이언트와 일일 한도 집계
//   - Brevo  : POST https://api.brevo.com/v3/smtp/email  (messageVersions로 한 요청에 여러 통, 무료 300통/일)
//   - Resend : POST https://api.resend.com/emails/batch   (한 요청에 최대 100통, 무료 100통/일 · 3,000통/월)
// 둘 다 HTTPS라 Render 무료 플랜(SMTP 포트 차단)에서도 중계 서버 없이 바로 동작한다.
const fs = require('fs');
const { db, getConfig } = require('../db');

const BREVO_URL = 'https://api.brevo.com/v3';
const RESEND_URL = 'https://api.resend.com';
const BREVO_CHUNK = 100;      // Brevo는 1,000 버전까지 받지만 본문이 길면 요청이 커지므로 100통씩
const RESEND_CHUNK = 100;     // Resend batch 최대 100통
const TIMEOUT_MS = 60000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const todayKst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

// ---------- 설정 ----------
function num(key, def) { const v = Number(getConfig(key)); return Number.isFinite(v) && v > 0 ? Math.floor(v) : def; }
function providerConfig() {
  return {
    brevo: { key: getConfig('BREVO_API_KEY').trim(), limit: num('BREVO_DAILY_LIMIT', 300) },
    resend: { key: getConfig('RESEND_API_KEY').trim(), limit: num('RESEND_DAILY_LIMIT', 100) },
    // 발송을 실제로 하지 않고 성공한 것처럼 기록 (화면·흐름 점검용)
    dryRun: /^(1|true|yes)$/i.test(String(getConfig('MAIL_DRY_RUN')).trim()),
    startHour: Math.min(23, Math.max(0, Number(getConfig('MAIL_SCHEDULE_HOUR') || 9) || 9)),
  };
}

// 오늘(한국 날짜) 발송사별 사용량. API가 접수한 건은 나중에 반송돼도 한도에서 빠지지 않으므로 sent·failed(반송) 모두 센다.
function usageToday() {
  const day = todayKst();
  const rows = db.prepare(`SELECT provider, COUNT(*) AS n FROM sends WHERE sent_at >= ? AND sent_at < date(?, '+1 day') AND provider IN ('brevo','resend') AND status IN ('sent','failed') AND accepted = 1 GROUP BY provider`)
    .all(day + ' 00:00:00', day);
  const out = { brevo: 0, resend: 0 };
  for (const r of rows) out[r.provider] = r.n;
  return out;
}

// 발송사가 계정 문제(미활성화·키 거부·도메인 거부)로 거절하면 잠시 그 발송사를 비워 두고 다른 발송사로 보낸다.
// (30분 뒤 한 번 다시 시도하고, 여전히 거절되면 다시 비워 둔다)
const HOLD_MS = 30 * 60 * 1000;
const hold = { brevo: null, resend: null };
function markUnavailable(provider, e) {
  hold[provider] = { kind: e.kind || 'request', reason: String(e.message || e).slice(0, 300), at: new Date().toISOString(), until: Date.now() + HOLD_MS };
  console.warn(`[providers] ${label(provider)} 잠시 사용 중지 (${hold[provider].kind}): ${hold[provider].reason}`);
}
function unavailable(provider) {
  const h = hold[provider];
  if (!h) return null;
  if (Date.now() > h.until) { hold[provider] = null; return null; }
  return h;
}
function clearUnavailable(provider) { hold[provider] = null; }

function quotaStatus() {
  const c = providerConfig();
  const used = usageToday();
  const one = (name) => {
    const configured = !!c[name].key || c.dryRun;
    const limit = c[name].limit;
    const h = unavailable(name);
    return { configured, limit, used: used[name], remaining: configured && !h ? Math.max(0, limit - used[name]) : 0, blocked: h ? h.reason : '', blockedKind: h ? h.kind : '', blockedAt: h ? h.at : null };
  };
  const brevo = one('brevo'), resend = one('resend');
  const scheduled = db.prepare("SELECT COUNT(*) AS n, MIN(scheduled_at) AS next FROM sends WHERE status = 'scheduled'").get();
  return {
    day: todayKst(), dryRun: c.dryRun, startHour: c.startHour,
    brevo, resend,
    limit: (brevo.configured ? brevo.limit : 0) + (resend.configured ? resend.limit : 0),
    used: used.brevo + used.resend,
    remaining: brevo.remaining + resend.remaining,
    scheduled: scheduled.n, nextScheduledAt: scheduled.next || null,
    configured: brevo.configured || resend.configured,
  };
}

// 다음 발송 예약 시각: 내일 MAIL_SCHEDULE_HOUR시 (한국 시간, 서버 TZ=Asia/Seoul 기준의 로컬 문자열)
function nextScheduleTime() {
  const c = providerConfig();
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(c.startHour, 0, 0, 0);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`;
}

// ---------- 공통 HTTP ----------
class ProviderError extends Error {
  constructor(message, { provider, status, code, kind }) {
    super(message);
    this.provider = provider; this.status = status; this.code = code;
    this.kind = kind;    // 'auth' | 'quota' | 'rate' | 'domain' | 'request' | 'network' | 'server'
  }
}

async function callJson(provider, url, { method = 'GET', headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new ProviderError(`${label(provider)} 서버에 연결하지 못했습니다: ${(e.cause && e.cause.message) || e.message}`, { provider, kind: 'network' });
  }
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 300) }; }
  if (res.ok) return data || {};
  throw classify(provider, res.status, data);
}

const label = (p) => (p === 'brevo' ? 'Brevo' : p === 'resend' ? 'Resend' : p);

// 서비스 응답을 담당자가 조치할 수 있는 종류로 분류
function classify(provider, status, data) {
  const code = String((data && (data.code || data.name)) || '');
  const msg = String((data && (data.message || data.error || data.raw)) || '').slice(0, 300);
  const lower = (code + ' ' + msg).toLowerCase();
  let kind = 'request';
  // Brevo 신규 계정: 트랜잭션 메일(SMTP) 발송이 활성화될 때까지 403 "Your SMTP account is not yet activated"
  if (/not (yet )?activated|under validation|account_under_validation|account is not active/.test(lower)) kind = 'activation';
  else if (status === 401 || status === 403 && /api.?key|unauthori|invalid key|forbidden/.test(lower) || /unauthorized|invalid_api_key|api key/.test(lower)) kind = 'auth';
  else if (/daily|quota|credit|limit_reached|not_enough|exceeded.*(day|daily|month)|plan/.test(lower) && !/rate/.test(lower)) kind = 'quota';
  else if (status === 402) kind = 'quota';
  else if (status === 429 || /rate.?limit|too many/.test(lower)) kind = 'rate';
  else if (/domain|sender|not verified|unverified|validation_error.*from|from.*address/.test(lower)) kind = 'domain';
  else if (status >= 500) kind = 'server';
  const human = {
    activation: `${label(provider)} 발송 계정이 아직 활성화되지 않았습니다 (HTTP ${status}). ${label(provider)}에 로그인해 계정 활성화(트랜잭션 메일 사용 승인)를 요청해 주세요. 활성화 전까지 발송은 자동으로 다른 발송사로 넘깁니다.`,
    auth: `${label(provider)} API 키가 거부되었습니다 (HTTP ${status}). 관리 › API 관리에서 키를 다시 확인해 주세요.`,
    quota: `${label(provider)} 오늘 발송 한도를 모두 사용했습니다 (HTTP ${status}). 남은 건은 다음 발송 시각으로 예약됩니다.`,
    rate: `${label(provider)} 요청이 너무 잦아 잠시 거절되었습니다 (HTTP ${status}).`,
    domain: `${label(provider)}가 보낸 사람 주소를 거부했습니다 (HTTP ${status}). 도메인 인증(DNS)과 MAIL_FROM 주소를 확인해 주세요.`,
    request: `${label(provider)} 요청 오류 (HTTP ${status})`,
    server: `${label(provider)} 서버 오류 (HTTP ${status})`,
    network: `${label(provider)} 연결 실패`,
  }[kind];
  return new ProviderError(`${human}${msg ? ' — ' + msg : ''}`, { provider, status, code, kind });
}

// ---------- Brevo ----------
// 제한(Restricted) 키는 "account" 같은 리소스 권한이 없을 수 있다 → 그 경우 트랜잭션 메일 권한만 확인하고 restricted 로 알린다
const NO_PERM = (e) => e && e.status === 403 && /not authorized for resource/i.test(e.message || '');
async function brevoVerify() {
  const { brevo } = providerConfig();
  if (!brevo.key) throw new Error('Brevo API 키가 설정되지 않았습니다. 관리 › API 관리에서 BREVO_API_KEY를 등록해 주세요.');
  const h = { headers: { 'api-key': brevo.key } };
  let acc = null, restricted = false, unverified = false;
  try { acc = await callJson('brevo', `${BREVO_URL}/account`, h); }
  catch (e) {
    if (!NO_PERM(e)) throw e;
    restricted = true;
    try { await callJson('brevo', `${BREVO_URL}/smtp/statistics/aggregatedReport?days=1`, h); }
    catch (e2) { if (!NO_PERM(e2)) throw e2; unverified = true; }   // 키는 유효하지만 조회 권한이 전혀 없음 (발송 권한만 있을 수 있음)
  }
  const plan = acc && Array.isArray(acc.plan) ? acc.plan.find((p) => p.type === 'free' || p.type === 'subscription') || acc.plan[0] : null;
  let senders = [];
  try { const s = await callJson('brevo', `${BREVO_URL}/senders`, h); senders = (s.senders || []).map((x) => ({ email: x.email, active: !!x.active })); } catch { /* 선택 정보 */ }
  return { restricted, unverified, email: acc ? acc.email : undefined, company: acc ? acc.companyName : undefined, credits: plan ? plan.credits : undefined, creditsType: plan ? plan.creditsType : undefined, senders };
}

// messages = [{ to, toName, subject, html, text, replyTo, headers }]  → [{ ok, id | error, temp }]
async function brevoSendBatch(from, messages) {
  const { brevo, dryRun } = providerConfig();
  if (dryRun) return messages.map((m, i) => ({ ok: true, id: `<dryrun.brevo.${Date.now()}.${i}@weplatform.kr>` }));
  const first = messages[0];
  const body = {
    sender: { name: from.name, email: from.email },
    subject: first.subject,
    htmlContent: first.html,
    textContent: first.text,
    ...(from.replyTo ? { replyTo: { email: from.replyTo } } : {}),
    // 자료 파일 첨부 (모든 수신자에게 같은 파일)
    ...(first.attachment ? { attachment: [{ name: first.attachment.filename, content: fs.readFileSync(first.attachment.path).toString('base64') }] } : {}),
    messageVersions: messages.map((m) => ({
      to: [{ email: m.to, ...(m.toName ? { name: m.toName } : {}) }],
      subject: m.subject,
      htmlContent: m.html,
      textContent: m.text,
      ...(m.replyTo ? { replyTo: { email: m.replyTo } } : {}),
    })),
    headers: { 'X-Mailin-Tag': first.tag || 'weplatform' },
  };
  const data = await callJson('brevo', `${BREVO_URL}/smtp/email`, { method: 'POST', headers: { 'api-key': brevo.key }, body });
  clearUnavailable('brevo');
  const ids = Array.isArray(data.messageIds) ? data.messageIds : (data.messageId ? [data.messageId] : []);
  return messages.map((m, i) => ({ ok: true, id: ids[i] || ids[0] || '' }));
}

// ---------- Resend ----------
async function resendVerify() {
  const { resend } = providerConfig();
  if (!resend.key) throw new Error('Resend API 키가 설정되지 않았습니다. 관리 › API 관리에서 RESEND_API_KEY를 등록해 주세요.');
  let d;
  try { d = await callJson('resend', `${RESEND_URL}/domains`, { headers: { Authorization: `Bearer ${resend.key}` } }); }
  catch (e) {
    // "Sending access" 전용 키는 도메인 조회가 막힌다 — 키 자체는 유효하므로 restricted 로 알린다
    if (e.status === 401 && /restricted to only send/i.test(e.message || '')) return { restricted: true, domains: null };
    throw e;
  }
  const domains = (d.data || []).map((x) => ({ name: x.name, status: x.status, region: x.region }));
  return { restricted: false, domains };
}

async function resendSendBatch(from, messages) {
  const { resend, dryRun } = providerConfig();
  if (dryRun) return messages.map((m, i) => ({ ok: true, id: `dryrun-resend-${Date.now()}-${i}` }));
  // 첨부가 있으면 묶음 API(/emails/batch)가 첨부를 받지 않으므로 한 통씩 보낸다 (초당 2요청 제한에 맞춰 쉬어 가며)
  if (messages[0] && messages[0].attachment) {
    const att = messages[0].attachment;
    const content = fs.readFileSync(att.path).toString('base64');
    const out = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      const one = {
        from: `${from.name} <${from.email}>`, to: [m.to], subject: m.subject, html: m.html, text: m.text,
        ...(m.replyTo || from.replyTo ? { reply_to: m.replyTo || from.replyTo } : {}),
        headers: { 'X-Entity-Ref-ID': String(m.ref || ''), ...(m.headers || {}) },
        attachments: [{ filename: att.filename, content }],
      };
      for (let attempt = 1; ; attempt++) {
        try {
          const data = await callJson('resend', `${RESEND_URL}/emails`, { method: 'POST', headers: { Authorization: `Bearer ${resend.key}` }, body: one });
          clearUnavailable('resend');
          out.push({ ok: true, id: data.id || '' });
          break;
        } catch (e) {
          if (e.kind === 'rate' && attempt < 3) { await sleep(1200 * attempt); continue; }
          if (i === 0) throw e;                       // 첫 통부터 거절이면 묶음 전체의 문제로 보고 위로 알린다
          out.push({ ok: false, error: e.message });
          break;
        }
      }
      if (i < messages.length - 1) await sleep(600);
    }
    return out;
  }
  const body = messages.map((m) => ({
    from: `${from.name} <${from.email}>`,
    to: [m.to],
    subject: m.subject,
    html: m.html,
    text: m.text,
    ...(m.replyTo || from.replyTo ? { reply_to: m.replyTo || from.replyTo } : {}),
    headers: { 'X-Entity-Ref-ID': String(m.ref || ''), ...(m.headers || {}) },
  }));
  // Resend 기본 속도 제한은 초당 2요청: 묶음 사이에 짧게 쉬고, 429면 잠시 뒤 두 번까지 다시 시도
  for (let attempt = 1; ; attempt++) {
    try {
      const data = await callJson('resend', `${RESEND_URL}/emails/batch`, { method: 'POST', headers: { Authorization: `Bearer ${resend.key}` }, body });
      clearUnavailable('resend');
      const ids = (data.data || []).map((x) => x.id);
      return messages.map((m, i) => ({ ok: true, id: ids[i] || '' }));
    } catch (e) {
      if (e.kind === 'rate' && attempt < 3) { await sleep(1200 * attempt); continue; }
      throw e;
    }
  }
}

module.exports = {
  providerConfig, quotaStatus, usageToday, nextScheduleTime, todayKst,
  brevoVerify, brevoSendBatch, resendVerify, resendSendBatch,
  markUnavailable, unavailable, clearUnavailable,
  ProviderError, label, BREVO_CHUNK, RESEND_CHUNK, sleep,
};
