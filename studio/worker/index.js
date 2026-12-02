// 위플랫폼 스튜디오 — Cloudflare Workers 백엔드 (무료 플랜). 정적 화면은 assets, /api/* 는 이 Worker.
// 저장소: Workers KV (STUDIO). 광고 데이터는 브랜드·매체별 조각으로 저장해 무료 플랜 CPU 제한(10ms) 안에서 문자열 그대로 합쳐 응답한다.

const DEFAULT_STATE = {
  brands: [
    { id: 'bo', name: 'Bang & Olufsen (B&O)', kw: ['뱅앤올룹슨', '베오플레이', '프리미엄 스피커'] },
    { id: 'bw', name: 'Bowers & Wilkins', kw: ['바워스앤윌킨스', '헤드폰 추천', '하이파이 스피커'] },
  ],
  platforms: {}, adAccounts: {}, influencers: [], tpl: null, competitors: [], lib: [], events: [], kwHist: [], camps: [], ugc: {}, social: {}, thr: 2, assignees: ['김담당', '이담당', '박담당'], noti: [], inboxState: {},
};
const STAFF_KEYS = Object.keys(DEFAULT_STATE), CLIENT_KEYS = ['influencers', 'tpl', 'lib', 'events', 'camps', 'ugc', 'noti', 'inboxState', 'kwHist'];
// 기본 계정: PBKDF2-SHA256(100k) 해시만 보관. 비밀번호를 바꾸려면 secret STUDIO_PW_WEPLATFORM01 / STUDIO_PW_BOBW01 설정 (설정되면 그 값 사용)
const USERS = {
  weplatform01: { role: 'staff', name: '위플랫폼 직원', env: 'STUDIO_PW_WEPLATFORM01', salt: 'f20aedfece97f03e3be4f3584d42947f', hash: '9e35690c6a2a98b179c744ebd04dddc6239611dc5c62ca29d2ea64438e1133ee' },
  bobw01: { role: 'client', name: 'B&W 고객사', brands: ['bw'], env: 'STUDIO_PW_BOBW01', salt: '9c1965522693f3054f8bb127977acf7c', hash: '2cc4a7d241bdbf952901b3b7d1c3bbeb35a194bf2bc8be3aee261dc6a2835dba' },
};
const CH_NAME = { naver: '네이버', google: '구글', meta: '메타' };

// ---------- 유틸 ----------
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const unhex = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const hmac = async (secret, data) => b64u(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(data)));
const same = (a, b) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; };
async function pbkdf2(pw, saltBytes) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: 100000 }, k, 256));
}
async function checkPw(env, u, pw) {
  const ep = env[u.env];
  if (ep) return same(String(pw), String(ep)); // 비밀번호를 secret 으로 지정한 경우
  return same(await pbkdf2(String(pw), unhex(u.salt)), u.hash);
}
const secret = env => env.STUDIO_SESSION_SECRET || '';
async function sessionUser(req, env) {
  const m = /(?:^|; )wps=([^;]+)/.exec(req.headers.get('Cookie') || ''); if (!m || !secret(env)) return null;
  const [body, sig] = m[1].split('.'); if (!body || !sig || !same(sig, await hmac(secret(env), body))) return null;
  try { const p = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/'))); return p.exp > Date.now() && USERS[p.id] ? { id: p.id, ...USERS[p.id] } : null; } catch { return null; }
}
const pub = u => ({ id: u.id, role: u.role, name: u.name, brands: u.brands || null });

async function getState(env) { return { ...JSON.parse(JSON.stringify(DEFAULT_STATE)), ...(await env.STUDIO.get('state', 'json') || {}) }; }
const viewFor = (st, u) => u.role === 'staff' ? st : { ...st, adAccounts: {}, influencers: (st.influencers || []).filter(r => u.brands.includes(r.b)), brands: st.brands.filter(b => u.brands.includes(b.id)), competitors: [], platforms: Object.fromEntries(Object.entries(st.platforms).filter(([k]) => u.brands.includes(k))) };

// ---------- 매체 수집기 ----------
const COL = {
  meta: {
    ok: env => !!env.META_ACCESS_TOKEN,
    async fetch(env, acct, since, until) {
      const id = String(acct).startsWith('act_') ? acct : 'act_' + acct, v = env.META_API_VERSION || 'v21.0';
      let url = `https://graph.facebook.com/${v}/${id}/insights?` + new URLSearchParams({ level: 'ad', time_increment: '1', limit: '500', fields: 'ad_name,impressions,clicks,spend,actions,action_values', time_range: JSON.stringify({ since, until }) });
      const rows = [], PUR = ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'], sm = (a) => (a || []).filter(x => PUR.includes(x.action_type)).reduce((s, x) => s + (+x.value || 0), 0);
      for (let i = 0; url && i < 20; i++) {
        const r = await fetch(url, { headers: { Authorization: 'Bearer ' + env.META_ACCESS_TOKEN } }), j = await r.json();
        if (!r.ok) throw new Error('meta ' + r.status + ' ' + (j.error && j.error.message));
        for (const x of j.data || []) rows.push({ d: x.date_start, cr: x.ad_name || '(이름 없음)', imp: +x.impressions || 0, clk: +x.clicks || 0, spend: +x.spend || 0, conv: sm(x.actions), rev: sm(x.action_values) });
        url = j.paging && j.paging.next;
      }
      return rows;
    },
  },
  naver: {
    ok: env => !!(env.NAVER_SEARCHAD_KEY && env.NAVER_SEARCHAD_SECRET),
    async fetch(env, customer, since, until) {
      const camps = await naverCall(env, customer, 'GET', '/ncc/campaigns'), rows = [];
      const fields = encodeURIComponent(JSON.stringify(['impCnt', 'clkCnt', 'salesAmt', 'ccnt', 'convAmt'])), tr = encodeURIComponent(JSON.stringify({ since, until }));
      for (let i = 0; i < camps.length; i += 20) {
        const chunk = camps.slice(i, i + 20), names = Object.fromEntries(chunk.map(c => [c.nccCampaignId, c.name]));
        const j = await naverCall(env, customer, 'GET', '/stats', `?ids=${chunk.map(c => c.nccCampaignId).join(',')}&fields=${fields}&timeRange=${tr}&timeIncrement=1`);
        for (const x of j.data || []) { const d = String(x.dateStart || x.statDt || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3').slice(0, 10); if (d) rows.push({ d, cr: names[x.id] || x.id, imp: +x.impCnt || 0, clk: +x.clkCnt || 0, spend: +x.salesAmt || 0, conv: +x.ccnt || 0, rev: +x.convAmt || 0 }); }
      }
      return rows;
    },
  },
  google: {
    ok: env => !!(env.GOOGLE_ADS_DEVELOPER_TOKEN && env.GOOGLE_ADS_CLIENT_ID && env.GOOGLE_ADS_CLIENT_SECRET && env.GOOGLE_ADS_REFRESH_TOKEN),
    async fetch(env, acct, since, until) {
      const cid = String(acct).replace(/-/g, ''), v = env.GOOGLE_ADS_API_VERSION || 'v20';
      const tr = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env.GOOGLE_ADS_CLIENT_ID, client_secret: env.GOOGLE_ADS_CLIENT_SECRET, refresh_token: env.GOOGLE_ADS_REFRESH_TOKEN, grant_type: 'refresh_token' }) }), tj = await tr.json();
      if (!tr.ok) throw new Error('google oauth ' + (tj.error || tr.status));
      const headers = { Authorization: 'Bearer ' + tj.access_token, 'developer-token': env.GOOGLE_ADS_DEVELOPER_TOKEN, 'Content-Type': 'application/json' };
      if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers['login-customer-id'] = env.GOOGLE_ADS_LOGIN_CUSTOMER_ID.replace(/-/g, '');
      const query = `SELECT segments.date, ad_group_ad.ad.id, ad_group_ad.ad.name, campaign.name, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM ad_group_ad WHERE segments.date BETWEEN '${since}' AND '${until}'`;
      const out = []; let pageToken;
      for (let i = 0; i < 10; i++) {
        const r = await fetch(`https://googleads.googleapis.com/${v}/customers/${cid}/googleAds:search`, { method: 'POST', headers, body: JSON.stringify({ query, pageSize: 10000, pageToken }) }), j = await r.json();
        if (!r.ok) throw new Error('google ' + r.status + ' ' + (j.error && j.error.message || ''));
        for (const x of j.results || []) out.push({ d: x.segments.date, cr: x.adGroupAd.ad.name || x.campaign.name || ('ad ' + x.adGroupAd.ad.id), imp: +x.metrics.impressions || 0, clk: +x.metrics.clicks || 0, spend: (+x.metrics.costMicros || 0) / 1e6, conv: +x.metrics.conversions || 0, rev: +x.metrics.conversionsValue || 0 });
        pageToken = j.nextPageToken; if (!pageToken) break;
      }
      return out;
    },
  },
};
async function naverCall(env, customer, method, p, query = '') {
  const ts = String(Date.now()), sig = await hmac2(env.NAVER_SEARCHAD_SECRET, `${ts}.${method}.${p}`);
  const r = await fetch('https://api.searchad.naver.com' + p + query, { method, headers: { 'X-Timestamp': ts, 'X-API-KEY': env.NAVER_SEARCHAD_KEY, 'X-Customer': String(customer), 'X-Signature': sig } });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('naver ' + r.status + ' ' + (j.title || j.message || '')); return j;
}
async function hmac2(sec, data) { // 네이버는 표준 base64
  const k = await crypto.subtle.importKey('raw', enc.encode(sec), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)))));
}

// ---------- 광고 데이터 (b|ch 조각 저장) ----------
const iso = d => d.toISOString().slice(0, 10);
async function syncAds(env, days) {
  const st = await getState(env), until = iso(new Date()), since = iso(new Date(Date.now() - days * 864e5)), cut = iso(new Date(Date.now() - 400 * 864e5)), results = [];
  const status = await env.STUDIO.get('ads-status', 'json') || {}, index = new Set(await env.STUDIO.get('ads-index', 'json') || []);
  for (const b of st.brands) for (const [key, col] of Object.entries(COL)) {
    const acct = (st.adAccounts[b.id] || {})[key]; if (!acct || !col.ok(env)) continue;
    const tag = b.id + '/' + key, shard = `ads:${b.id}:${CH_NAME[key]}`;
    try {
      const rows = await col.fetch(env, acct, since, until);
      const old = (await env.STUDIO.get(shard, 'json') || []).filter(r => r.d >= cut && !(r.d >= since && r.d <= until));
      await env.STUDIO.put(shard, JSON.stringify(old.concat(rows.map(r => ({ b: b.id, ch: CH_NAME[key], ...r })))));
      index.add(shard); status[tag] = { ok: true, at: new Date().toISOString(), rows: rows.length }; results.push({ tag, ok: true, rows: rows.length });
    } catch (e) { status[tag] = { ok: false, at: new Date().toISOString(), error: e.message }; results.push({ tag, ok: false, error: e.message }); }
  }
  await env.STUDIO.put('ads-status', JSON.stringify(status)); await env.STUDIO.put('ads-index', JSON.stringify([...index]));
  return { results };
}

// ---------- 요청 처리 ----------
async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname.replace(/^\/api\//, ''), m = req.method;
  if (m !== 'GET' && req.headers.get('Origin') && new URL(req.headers.get('Origin')).host !== url.host) return json({ error: 'origin' }, 403);
  if (path === 'health') return json({ ok: true });
  if (!secret(env)) return json({ error: 'STUDIO_SESSION_SECRET 미설정' }, 500);
  if (path === 'login' && m === 'POST') {
    const { id, password } = await req.json().catch(() => ({})), u = USERS[id];
    if (!u || !(await checkPw(env, u, password))) return json({ error: 'ID 또는 비밀번호가 올바르지 않습니다.' }, 401);
    const body = btoa(JSON.stringify({ id, exp: Date.now() + 12 * 3600e3 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return json(pub({ id, ...u }), 200, { 'Set-Cookie': `wps=${body}.${await hmac(secret(env), body)}; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax` });
  }
  if (path === 'logout' && m === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': 'wps=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax' });
  const u = await sessionUser(req, env); if (!u) return json({ error: 'login' }, 401);
  const staff = u.role === 'staff';
  if (path === 'me') return json(pub(u));
  if (path === 'state' && m === 'GET') return json(viewFor(await getState(env), u));
  if (path.startsWith('state/') && m === 'PUT') {
    const k = path.slice(6), b = await req.json().catch(() => ({}));
    if (!STAFF_KEYS.includes(k) || (!staff && !CLIENT_KEYS.includes(k))) return json({ error: 'forbidden key' }, 403);
    if (!('value' in b)) return json({ error: 'value required' }, 400);
    if (k === 'competitors' && b.value.length > 10) return json({ error: '경쟁사는 최대 10개' }, 400);
    const st = await env.STUDIO.get('state', 'json') || {};
    if (k === 'influencers' && !staff) b.value = (st.influencers || []).filter(r => !u.brands.includes(r.b)).concat((b.value || []).filter(r => u.brands.includes(r.b))); // 고객사는 자기 브랜드 후보만 수정
    st[k] = b.value; await env.STUDIO.put('state', JSON.stringify(st)); return json({ ok: true });
  }
  if (path === 'integrations') return json({ naver: COL.naver.ok(env), google: COL.google.ok(env), meta: COL.meta.ok(env), ga4: !!env.GA4_PROPERTY_ID, instagram: !!(env.META_ACCESS_TOKEN && env.IG_USER_ID), higgs: !!env.HIGGSFIELD_API_KEY, slack: !!env.SLACK_WEBHOOK_URL, kakao: !!env.KAKAO_ALIMTALK_KEY });
  if (path === 'ads' && m === 'GET') {
    const ok = new Set(viewFor(await getState(env), u).brands.map(b => b.id)), idx = (await env.STUDIO.get('ads-index', 'json') || []).filter(s => ok.has(s.split(':')[1]));
    const parts = (await Promise.all(idx.map(s => env.STUDIO.get(s)))).filter(Boolean).map(t => t.slice(1, -1)).filter(Boolean); // 파싱 없이 이어 붙임
    const status = staff ? await env.STUDIO.get('ads-status') : null;
    return new Response(`{"rows":[${parts.join(',')}]${status ? ',"status":' + status : ''}}`, { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  if (path === 'ads/sync' && m === 'POST') { if (!staff) return json({ error: 'staff only' }, 403); const b = await req.json().catch(() => ({})); return json(await syncAds(env, Math.min(+b.days || 7, 365))); }
  // ---------- 인스타그램 공개 계정 분석 (Meta Graph API · Business Discovery / 해시태그 검색) ----------
  // 필요: 우리 쪽 인스타그램 비즈니스 계정 ID(IG_USER_ID)와 그 계정의 Graph API 토큰(META_ACCESS_TOKEN).
  // 대상 계정이 비즈니스/크리에이터 공개 계정이어야 분석된다 (개인 계정은 수동 입력).
  if (path === 'ig/enrich' && m === 'POST') {
    if (!env.META_ACCESS_TOKEN || !env.IG_USER_ID) return json({ error: 'instagram not configured' }, 501);
    const { usernames } = await req.json().catch(() => ({})), list = [...new Set((usernames || []).map(x => String(x).replace(/^@/, '').trim()).filter(Boolean))].slice(0, 15), v = env.META_API_VERSION || 'v21.0';
    const out = await Promise.all(list.map(async un => {
      const f = 'business_discovery.username(' + un + '){username,name,biography,followers_count,follows_count,media_count,profile_picture_url,media.limit(30){like_count,comments_count,timestamp,permalink,caption,media_type}}';
      try {
        const r = await fetch(`https://graph.facebook.com/${v}/${env.IG_USER_ID}?fields=${encodeURIComponent(f)}`, { headers: { Authorization: 'Bearer ' + env.META_ACCESS_TOKEN } }), j = await r.json();
        if (!r.ok) return { username: un, error: (j.error && j.error.error_user_msg) || (j.error && j.error.message) || r.status };
        const bd = j.business_discovery, media = (bd.media && bd.media.data) || [], fl = bd.followers_count || 0, cut = Date.now() - 30 * 864e5;
        const eng = media.length ? media.reduce((s, x) => s + (x.like_count || 0) + (x.comments_count || 0), 0) / media.length : 0;
        const email = ((bd.biography || '').match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [''])[0];
        return { username: bd.username, name: bd.name || '', bio: (bd.biography || '').slice(0, 300), followers: fl, follows: bd.follows_count || 0, mediaCount: bd.media_count || 0, avatar: bd.profile_picture_url || '', er: fl ? eng / fl : 0, avgLikes: Math.round(media.reduce((s, x) => s + (x.like_count || 0), 0) / (media.length || 1)), avgComments: Math.round(media.reduce((s, x) => s + (x.comments_count || 0), 0) / (media.length || 1)), posts30: media.filter(x => Date.parse(x.timestamp) >= cut).length, email, recent: media.slice(0, 6).map(x => ({ url: x.permalink, likes: x.like_count || 0, comments: x.comments_count || 0, cap: (x.caption || '').slice(0, 80) })), captions: media.map(x => x.caption || '').join(' ').slice(0, 6000) };
      } catch (e) { return { username: un, error: e.message }; }
    }));
    return json({ rows: out });
  }
  if (path === 'ig/hashtag') {
    if (!env.META_ACCESS_TOKEN || !env.IG_USER_ID) return json({ error: 'instagram not configured' }, 501);
    const q = (url.searchParams.get('q') || '').replace(/^#/, '').replace(/\s+/g, ''), v = env.META_API_VERSION || 'v21.0', H = { Authorization: 'Bearer ' + env.META_ACCESS_TOKEN };
    if (!q) return json({ error: 'q required' }, 400);
    try {
      const r1 = await fetch(`https://graph.facebook.com/${v}/ig_hashtag_search?user_id=${env.IG_USER_ID}&q=${encodeURIComponent(q)}`, { headers: H }), j1 = await r1.json();
      if (!r1.ok || !j1.data || !j1.data[0]) return json({ error: (j1.error && j1.error.message) || '해시태그를 찾지 못했습니다' }, 502);
      const r2 = await fetch(`https://graph.facebook.com/${v}/${j1.data[0].id}/top_media?user_id=${env.IG_USER_ID}&limit=30&fields=${encodeURIComponent('id,caption,like_count,comments_count,permalink,media_type,timestamp')}`, { headers: H }), j2 = await r2.json();
      if (!r2.ok) return json({ error: (j2.error && j2.error.message) || r2.status }, 502);
      return json({ rows: (j2.data || []).map(x => ({ url: x.permalink, likes: x.like_count || 0, comments: x.comments_count || 0, cap: (x.caption || '').slice(0, 140), at: x.timestamp })) });
    } catch (e) { return json({ error: e.message }, 502); }
  }
  if (path === 'keywords') {
    const q = (url.searchParams.get('q') || '').trim().replace(/\s+/g, ''); if (!q) return json({ error: 'q required' }, 400);
    if (!COL.naver.ok(env) || !env.NAVER_SEARCHAD_CUSTOMER) return json({ error: 'naver not configured' }, 501);
    try {
      const j = await naverCall(env, env.NAVER_SEARCHAD_CUSTOMER, 'GET', '/keywordstool', `?hintKeywords=${encodeURIComponent(q)}&showDetail=1`), n = v => typeof v === 'number' ? v : 0;
      return json({ source: 'naver', rows: (j.keywordList || []).slice(0, 10).map(x => ({ kw: x.relKeyword, pc: n(x.monthlyPcQcCnt), mobile: n(x.monthlyMobileQcCnt), avgClick: n(x.monthlyAvePcClkCnt) + n(x.monthlyAveMobileClkCnt), comp: x.compIdx })) });
    } catch (e) { return json({ error: e.message }, 502); }
  }
  if (path === 'notify' && m === 'POST') {
    const { channel, text } = await req.json().catch(() => ({}));
    if (channel !== 'Slack' || !env.SLACK_WEBHOOK_URL) return json({ error: (channel || '') + ' not configured' }, 501);
    try { const r = await fetch(env.SLACK_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: String(text).slice(0, 1500) }) }); return json({ ok: r.ok }, r.ok ? 200 : 502); } catch (e) { return json({ error: e.message }, 502); }
  }
  if (path.startsWith('generate/')) return staff ? json({ error: env.HIGGSFIELD_API_KEY ? 'higgsfield adapter not implemented' : 'higgsfield not configured' }, 501) : json({ error: 'staff only' }, 403);
  return json({ error: 'not found' }, 404);
}

export default {
  fetch: (req, env) => handle(req, env).catch(e => json({ error: 'server: ' + e.message }, 500)),
  scheduled: (_e, env, ctx) => ctx.waitUntil(syncAds(env, 7)), // 6시간마다 최근 7일
};
