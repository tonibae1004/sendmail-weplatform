/* 위플랫폼 스튜디오 – 프로토타입 SPA (서버 없음, 상태는 localStorage) */
const KEY = 'wps_state_v1';
const defaults = () => ({
  brands: JSON.parse(JSON.stringify(DEFAULT_BRANDS)), sel: 'all', platforms: {}, competitors: [], lib: [], events: [],
  kwHist: [], camps: [], influencers: [], tpl: null, ugc: {}, apis: {}, social: {}, thr: 2, assignees: ['김담당', '이담당', '박담당'], noti: [], inboxState: {}, period: 'month',
});
let S = (() => { try { return { ...defaults(), ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return defaults(); } })();
const LOCAL_UI = { sel: S.sel, period: S.period };
let MODE = 'local', SENT = {}, ROLE = 'staff', saveT;
const CLIENT_KEYS = ['lib', 'events', 'camps', 'ugc', 'noti', 'inboxState', 'kwHist'], UI_KEYS = ['sel', 'period'];
async function api(path, opt = {}) {
  const r = await fetch('/api/' + path, { ...opt, headers: { 'Content-Type': 'application/json' }, body: opt.body ? JSON.stringify(opt.body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(j.error || r.status), { status: r.status }); return j;
}
function syncServer() { // 바뀐 키만 서버에 저장 (고객사는 허용된 키만)
  clearTimeout(saveT);
  saveT = setTimeout(async () => {
    for (const k of Object.keys(S)) {
      if (UI_KEYS.includes(k) || (ROLE === 'client' && !CLIENT_KEYS.includes(k))) continue;
      const v = JSON.stringify(S[k]); if (SENT[k] === v) continue;
      try { await api('state/' + k, { method: 'PUT', body: { value: S[k] } }); SENT[k] = v; } catch (e) { toast('서버 저장 실패: ' + e.message); }
    }
  }, 300);
}
const save = () => {
  try { localStorage.setItem(KEY, JSON.stringify(MODE === 'server' ? Object.fromEntries(UI_KEYS.map(k => [k, S[k]])) : S)); } catch { }
  if (MODE === 'server') syncServer();
  window.__extraBrands = S.brands.filter(b => !DEFAULT_BRANDS.some(d => d.id === b.id)).map(b => b.id); };
window.__extraBrands = S.brands.filter(b => !DEFAULT_BRANDS.some(d => d.id === b.id)).map(b => b.id);
let USER = null, PAGE = 'dash', CAL = new Date(new Date().getFullYear(), new Date().getMonth(), 1), SUB = {};

const NAV = [
  ['', '대시보드'], ['dash', '대시보드'],
  ['grp', '콘텐츠 제작'], ['img', '이미지 생성'], ['vid', '영상 생성'], ['lib', '라이브러리'],
  ['grp', '소셜미디어 관리'], ['cal', '캘린더·캠페인'], ['inbox', 'VOC 통합 수신함'], ['report', '성과 리포트'], ['comp', '경쟁사 모니터링'],
  ['grp', '인플루언서'], ['ifind', '인스타 발굴·등록'], ['icamp', '컨택·시딩 관리'], ['iugc', 'UGC 모니터링'],
  ['grp', '평판'], ['rep', '리뷰·브랜드 평판'],
  ['grp', '관리', 'staff'], ['admin', '관리'],
].filter(x => x[0] !== '');
const TITLES = Object.fromEntries(NAV.filter(x => x[0] !== 'grp').map(x => [x[0], x[1]]));

// ---------- 공통 ----------
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 2600); };
const today = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); };
const ymd = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const brandName = id => id === 'all' ? '전체 브랜드' : (S.brands.find(b => b.id === id) || {}).name || id;
const curBrand = () => S.sel;
const delta = (a, b) => { if (!b) return ''; const d = a / b - 1; return `<small class="${d >= 0 ? 'up' : 'dn'}">${d >= 0 ? '▲' : '▼'} ${Math.abs(d * 100).toFixed(1)}%</small>`; };
function line(vals, color = 'var(--pri)') {
  const mx = Math.max(...vals), mn = Math.min(...vals), W = 400, H = 100, sx = W / (vals.length - 1 || 1);
  const pts = vals.map((v, i) => `${(i * sx).toFixed(1)},${(H - 8 - ((v - mn) / ((mx - mn) || 1)) * (H - 16)).toFixed(1)}`).join(' ');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><polyline fill="none" stroke="${color}" stroke-width="2.5" vector-effect="non-scaling-stroke" points="${pts}"/></svg>`;
}
const bar = (v, mx, c) => `<div class="bar"><i style="width:${Math.min(100, v / mx * 100)}%;${c ? 'background:' + c : ''}"></i></div>`;
const table = (heads, rows, cls = '') => `<div class="tbl-w"><table class="${cls}"><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const tabs = (key, opts, cur) => `<div class="tabs">${opts.map(([v, l]) => `<button class="btn sm ${cur === v ? 'on' : ''}" data-act="sub" data-k="${key}" data-v="${v}">${l}</button>`).join('')}</div>`;
const sub = (k, d) => SUB[k] ?? d;
function wrap(txt, ctx, maxW) {
  const out = []; let line = '';
  for (const ch of String(txt)) { if (ch === '\n') { out.push(line); line = ''; continue; } const t = line + ch; if (ctx.measureText(t).width > maxW && line) { out.push(line); line = ch; } else line = t; }
  if (line) out.push(line); return out;
}
const GRADS = [['#1b2a6b', '#6b4bd6'], ['#0f4c5c', '#2fa88a'], ['#5c1a3a', '#e0613b'], ['#232526', '#5b6577']];
function drawCard(cv, i, text, W, H, brand, sub2) {
  const c = cv.getContext('2d'); cv.width = W; cv.height = H;
  const g = c.createLinearGradient(0, 0, W, H); g.addColorStop(0, GRADS[i % 4][0]); g.addColorStop(1, GRADS[i % 4][1]);
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  c.fillStyle = 'rgba(255,255,255,.08)'; c.beginPath(); c.arc(W * .85, H * .15, Math.min(W, H) * .3, 0, 7); c.fill();
  c.fillStyle = '#fff'; c.textAlign = 'center'; c.textBaseline = 'middle';
  const fs = Math.round(Math.min(W, H) * (W < H ? .075 : .06)); c.font = `700 ${fs}px "Malgun Gothic",sans-serif`;
  const ls = wrap(text, c, W * .8), lh = fs * 1.4, y0 = H / 2 - (ls.length - 1) * lh / 2;
  ls.forEach((l, k) => c.fillText(l, W / 2, y0 + k * lh));
  c.font = `400 ${Math.round(fs * .45)}px "Malgun Gothic",sans-serif`; c.fillStyle = 'rgba(255,255,255,.75)';
  c.fillText(sub2 || '', W / 2, H * .08); c.fillText(brand || '', W / 2, H * .94);
}
function thumb(cv) { const t = document.createElement('canvas'); t.width = 135; t.height = Math.round(135 * cv.height / cv.width); t.getContext('2d').drawImage(cv, 0, 0, t.width, t.height); return t.toDataURL('image/jpeg', .6); }
const reviewHtml = r => r.ok ? '<div class="ok-box">✔ 카피 품질·정책 검수 통과</div>' : `<div class="bad-box">${r.issues.map(i => `⚠ <b>${esc(i.word)}</b> — ${esc(i.msg)}`).join('<br>')}${r.issues.length && r.quality.length ? '<br>' : ''}${r.quality.map(q => '✎ ' + esc(q)).join('<br>')}</div>`;

// ---------- 1. 대시보드 ----------
function vDash() {
  const b = curBrand(), p = sub('period', S.period), name = brandName(b);
  const per = { day: '일간', week: '주간', month: '월간' }[p];
  const totals = i => { const rows = CHANNELS.map(c => bucket(b, c, p, i)); return agg(rows.map(r => ({ imp: r.imp, clk: r.clk, spend: r.spend, conv: r.conv, rev: r.rev }))); };
  const cur = totals(0), prv = totals(1);
  const kpi = (l, v, a, b2) => `<div class="kpi"><small>${l}</small><b>${v}</b>${delta(a, b2)}</div>`;
  const chRows = CHANNELS.map(c => { const x = bucket(b, c, p, 0); return [c, fmt(x.spend), fmt(x.rev), x.roas.toFixed(2), pct(x.cvr), fmt(x.imp), fmt(x.clk), pct(x.ctr, 2), fmt(x.cpa)]; });
  const cc = sub('cch', '네이버');
  const crs = creatives(b, cc);
  const items = contentItems(b), ss = sentimentSummary(b), kwList = [...new Set(S.kwHist.concat(b === 'all' ? S.brands.flatMap(x => x.kw) : (S.brands.find(x => x.id === b) || { kw: [] }).kw))];
  const fixes = ss.neg.slice(0, 4);
  const q = sub('kwq', ''), shown = (q ? [q] : kwList.slice(0, 5)).map(kwMetrics);
  const mhead = shown[0] ? shown[0].months.map(m => m.ym) : [];
  return `
  ${MODE === 'server' ? `<div class="${isReal(b) ? 'ok-box' : 'bad-box'}">${isReal(b) ? '✔ 광고 지표: 연동된 매체의 실데이터입니다. 계정이 없는 매체는 0으로 표시됩니다.' : '⚠ 광고 지표: 아직 수집된 데이터가 없어 샘플 데이터를 표시 중입니다. (관리 › 광고 계정 연동)'}</div>` : ''}<div class="row"><b>${esc(name)}</b>${tabs('period', [['day', '일간'], ['week', '주간'], ['month', '월간']], p)}<span class="muted">현재 ${per} 기준, 직전 ${per} 대비</span></div>
  <div class="kpis">${kpi('광고비', fmt(cur.spend) + '원', cur.spend, prv.spend)}${kpi('매출', fmt(cur.rev) + '원', cur.rev, prv.rev)}${kpi('ROAS', cur.roas.toFixed(2), cur.roas, prv.roas)}${kpi('전환율', pct(cur.cvr), cur.cvr, prv.cvr)}${kpi('노출수', fmt(cur.imp), cur.imp, prv.imp)}${kpi('클릭수', fmt(cur.clk), cur.clk, prv.clk)}${kpi('CTR', pct(cur.ctr, 2), cur.ctr, prv.ctr)}${kpi('CPA', fmt(cur.cpa) + '원', cur.cpa, prv.cpa)}</div>
  <div class="grid g2"><div class="card"><h3>매출 추이 (${per})</h3>${line(series(b, p, 'rev'))}</div><div class="card"><h3>ROAS 추이 (${per})</h3>${line(series(b, p, 'roas'), 'var(--ok)')}</div></div>
  <div class="card"><h3>① 채널별 광고 현황 (${per})</h3>${table(['매체', '광고비', '매출', 'ROAS', '전환율', '노출수', '클릭수', '클릭율', 'CPA'], chRows)}
   <h4>매체별 우수 광고 소재 (ROAS 순)</h4>${tabs('cch', CHANNELS.map(c => [c, c]), cc)}
   ${table(['순위 · 소재', '광고비', '매출', 'ROAS', 'CTR', '클릭'], crs.map((x, i) => [`${i + 1}. ${esc(x.name)}`, fmt(x.spend), fmt(x.rev), x.roas.toFixed(2), pct(x.ctr, 2), fmt(x.clicks)]))}</div>
  <div class="card"><h3>② 광고 외 콘텐츠 현황 (반응 우수순)</h3>${tabs('cp', [['all', '전체'], ...CONTENT_PLATFORMS.map(x => [x, x])], sub('cp', 'all'))}
   ${table(['콘텐츠', '플랫폼', '좋아요', '댓글', '공유'], items.filter(x => sub('cp', 'all') === 'all' || x.platform === sub('cp', 'all')).slice(0, 8).map(x => [esc(x.title), x.platform, fmt(x.likes), fmt(x.comments), fmt(x.shares)]))}</div>
  <div class="grid g2"><div class="card"><h3>③ 키워드 분석 (콘텐츠 통합 감성)</h3>
    <div class="row"><span class="tag ok">긍정 ${fmt(ss.P)}</span><span class="tag">중립 ${fmt(ss.neu)}</span><span class="tag bad">부정 ${fmt(ss.N)}</span><span>감성지수 <b>${ss.score.toFixed(2)}</b></span></div>
    <h4>긍정 키워드</h4>${ss.pos.slice(0, 5).map(x => `<div class="row"><span style="width:90px">${x.k}</span>${bar(x.n, ss.pos[0].n)}<small>${x.n}</small></div>`).join('')}
    <h4>부정 키워드</h4>${ss.neg.slice(0, 5).map(x => `<div class="row"><span style="width:90px">${x.k}</span>${bar(x.n, ss.neg[0].n, 'var(--bad)')}<small>${x.n}</small></div>`).join('')}</div>
   <div class="card"><h3>보완점 정리 · 소재 제안</h3><div class="list">${fixes.map(x => `<div class="item"><b>${x.k} (${x.n}건)</b><span>보완: ${FIX[x.k]}</span><span class="muted">소재: “${ss.pos[0].k}” 강점과 결합한 ${x.k} 해소형 카드뉴스 4컷 / 15초 숏츠</span></div>`).join('')}</div><p class="note">현재는 규칙 기반 제안입니다. LLM 연동 시 이 영역을 AI 응답으로 교체합니다.</p></div></div>
  <div class="card"><h3>④ 검색량 분석</h3><form class="row" data-form="kwsearch"><input id="kwq" placeholder="키워드 입력 후 조회 (예: 블루투스 스피커)" value="${esc(q)}" style="max-width:360px"><button class="btn primary">조회</button>${q ? '<button type="button" class="btn" data-act="kwclear">초기화</button>' : ''}</form>${q && SUB.kwReal ? '<h4>네이버 검색광고 실데이터 (월간, 연관 키워드)</h4>' + table(['키워드', 'PC', '모바일', '월 평균 클릭', '경쟁도'], SUB.kwReal.map(x => [esc(x.kw), fmt(x.pc), fmt(x.mobile), fmt(x.avgClick), esc(x.comp)])) : ''}
   ${table(['키워드', '월 평균 검색량', '연간 총 검색량', '3개월 전 대비(%)', 'CPC', '광고경쟁도(%)', '검색노출타입', '검색 인텐트', '성별 특성', '남성(%)', '여성(%)', '연령대별 특성', ...mhead],
    shown.map(k => [esc(k.kw), fmt(k.avg), fmt(k.total), `<span class="${k.delta >= 0 ? 'up' : 'dn'}">${(k.delta * 100).toFixed(1)}</span>`, fmt(k.cpc), k.comp, k.type, k.intent, k.gender, k.male, k.female, k.age, ...k.months.map(m => fmt(m.v))]))}</div>`;
}

// ---------- 2. 콘텐츠 제작 ----------
function brandKwOpts() { const b = S.brands.find(x => x.id === curBrand()); return (b ? b.kw : S.brands.flatMap(x => x.kw)); }
let IMG_CUTS = null;
function vImg() {
  return `<div class="card"><h3>이미지 생성 — 릴스용 카드뉴스 4컷 (1080×1920, 9:16)</h3>
  <div class="grid g2"><div class="list">
   <label>제목<input id="i_t" value="${esc(sub('i_t', ''))}" placeholder="예) 겨울 시즌, 거실을 콘서트홀로"></label>
   <label>설명<textarea id="i_d" placeholder="제품·서비스 설명">${esc(sub('i_d', ''))}</textarea></label>
   <label>이벤트 내용<textarea id="i_e" placeholder="예) 매장 방문 시 상담 후 청음 체험">${esc(sub('i_e', ''))}</textarea></label>
   <label>핵심 키워드 (관리에서 등록한 키워드 활용)<input id="i_k" list="kwl" placeholder="키워드"><datalist id="kwl">${brandKwOpts().map(k => `<option value="${esc(k)}">`).join('')}</datalist></label>
   <div class="row"><button class="btn primary" data-act="mkimg">이미지 4장 생성</button></div></div>
   <div id="imgout"><p class="muted">입력 후 생성하면 4컷이 여기에 표시됩니다. 힉스필드 API가 연결되면 배경 이미지가 AI 생성본으로 대체됩니다(현재는 그라데이션 카드).</p></div></div></div>`;
}
function mkImg() {
  const t = $('#i_t').value.trim(), d = $('#i_d').value.trim(), e = $('#i_e').value.trim(), k = $('#i_k').value.trim();
  SUB.i_t = t; SUB.i_d = d; SUB.i_e = e;
  if (!t) return toast('제목을 입력하세요');
  const texts = [t, d || (k ? k + ' 이야기' : '브랜드 스토리'), e || '지금 확인해 보세요', (brandName(curBrand()) !== '전체 브랜드' ? brandName(curBrand()) : '') + '\n자세히 보기'];
  const rv = reviewCopy([t, d, e].join('\n'));
  $('#imgout').innerHTML = `${reviewHtml(rv)}<div class="media" id="cuts" style="margin:10px 0"></div><div class="row"><button class="btn" data-act="dlimg">PNG 4장 다운로드</button><button class="btn primary" data-act="saveimg" ${rv.issues.length ? 'data-warn="1"' : ''}>라이브러리 저장 (익일 업로드 예약)</button></div>`;
  IMG_CUTS = [];
  texts.forEach((x, i) => { const cv = document.createElement('canvas'); drawCard(cv, i, x, 1080, 1920, brandName(curBrand()), `${i + 1}/4`); $('#cuts').appendChild(cv); IMG_CUTS.push(cv); });
  IMG_CUTS.meta = { title: t, ok: rv.ok };
}
function dlCanvas(cv, name) { cv.toBlob(b => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 3000); }); }

let VID = null;
function vVid() {
  const sc = ['도입', '중반', '절정', '결말'], o = sub('v_o', 'v');
  return `<div class="card"><h3>영상 생성 — 쇼츠 · 릴스 · 틱톡 (15초)</h3>
  <div class="grid g2"><div class="list">
   <label>용도<select id="v_p"><option>유튜브 쇼츠</option><option>인스타 릴스</option><option>틱톡</option></select></label>
   <label>화면 비율<select id="v_o"><option value="v" ${o === 'v' ? 'selected' : ''}>세로형 9:16 · 1080×1920 FHD</option><option value="h" ${o === 'h' ? 'selected' : ''}>가로형 16:9 · 1920×1080 FHD</option></select></label>
   ${sc.map((s, i) => `<label>${i + 1}. ${s} 자막<input class="v_s" placeholder="${s} 자막 (한 줄 28자 이내)" value="${esc(sub('v_s' + i, ''))}"></label>`).join('')}
   <div class="row"><button class="btn primary" data-act="mkvid">영상 생성 (약 15초 소요)</button></div></div>
   <div id="vidout"><p class="muted">브라우저에서 15초 길이 WebM으로 렌더링합니다. MP4 변환·AI 영상 소스는 서버(ffmpeg)·힉스필드 연동 단계에서 추가합니다.</p></div></div></div>`;
}
async function mkVid() {
  const subs = [...document.querySelectorAll('.v_s')].map(x => x.value.trim()); subs.forEach((s, i) => SUB['v_s' + i] = s);
  if (subs.some(s => !s)) return toast('4개 자막을 모두 입력하세요');
  const rv = reviewCopy(subs.join('\n')); const v = $('#v_o').value === 'v'; SUB.v_o = v ? 'v' : 'h';
  const W = v ? 1080 : 1920, H = v ? 1920 : 1080, plat = $('#v_p').value;
  const out = $('#vidout'); out.innerHTML = reviewHtml(rv) + '<div class="media ' + (v ? '' : 'wide') + '"><canvas id="vcv"></canvas></div><p id="vprog" class="muted">녹화 중…</p>';
  if (typeof MediaRecorder === 'undefined') return out.insertAdjacentHTML('beforeend', '<p class="err">이 브라우저는 영상 녹화를 지원하지 않습니다.</p>');
  const cv = $('#vcv'); cv.width = W; cv.height = H;
  const stream = cv.captureStream(30), chunks = [], mime = ['video/webm;codecs=vp9', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 6e6 }); rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const done = new Promise(r => rec.onstop = r); rec.start(); const t0 = performance.now(), D = 15000, c = cv.getContext('2d');
  await new Promise(res => { (function f(now) {
    const t = Math.max(0, now - t0), i = Math.min(3, Math.floor(t / (D / 4))), loc = (t % (D / 4)) / (D / 4);
    drawCard(cv, i, subs[i], W, H, brandName(curBrand()), ['도입', '중반', '절정', '결말'][i]);
    c.fillStyle = `rgba(0,0,0,${Math.max(0, .5 - loc * 3)})`; c.fillRect(0, 0, W, H); // 장면 전환 페이드
    c.fillStyle = 'rgba(255,255,255,.8)'; c.fillRect(0, H - 10, W * Math.min(1, t / D), 10);
    const pg = $('#vprog'); if (pg) pg.textContent = `녹화 중… ${(t / 1000).toFixed(1)} / 15초`;
    if (t < D) requestAnimationFrame(f); else res();
  })(performance.now()); });
  rec.stop(); await done;
  const blob = new Blob(chunks, { type: 'video/webm' }), url = URL.createObjectURL(blob);
  VID = { thumb: thumb(cv), title: subs[0], plat, v, ok: rv.ok, issues: rv.issues.length };
  out.innerHTML = `${reviewHtml(rv)}<div class="media ${v ? '' : 'wide'}"><video src="${url}" controls></video></div><div class="row" style="margin-top:8px"><a class="btn" href="${url}" download="short-${plat}.webm">WebM 다운로드</a><button class="btn primary" data-act="savevid">라이브러리 저장 (익일 업로드 예약)</button></div>`;
}
function vLib() {
  const conn = Object.entries(S.social).filter(([, v]) => v).map(([k]) => k);
  const tm = new Date(today().getTime() + 864e5);
  return `<div class="card"><h3>라이브러리 — 생성 콘텐츠 일별 관리</h3>
  <p class="note">저장된 소재는 <b>익일 09:00</b> 연동된 매체로 자동 업로드 예약됩니다 (현재 연동: ${conn.length ? conn.join(', ') : '없음 — 관리 › 계정 연동에서 로그인 연동'}). 이 프로토타입은 업로드를 모의 처리하며, 실제 업로드는 각 매체 OAuth·API 서버 구현이 필요합니다.</p>
  ${S.lib.length ? Object.entries(S.lib.reduce((m, x) => ((m[x.date] ||= []).push(x), m), {})).sort().reverse().map(([d, xs]) => `<h4>${d}</h4><div class="media">${xs.map(x => `<div class="item" style="width:170px"><img src="${x.thumb}" style="width:100%"><b style="font-size:12px">${esc(x.title)}</b><span class="tag ${x.status === '업로드 완료(모의)' ? 'ok' : 'warn'}">${x.type} · ${x.status}</span><small class="muted">예약일 ${x.up}</small><div class="row"><button class="btn sm" data-act="liblater" data-id="${x.id}">내일로</button><button class="btn sm" data-act="libdel" data-id="${x.id}">삭제</button></div></div>`).join('')}</div>`).join('') : '<p class="muted">저장된 콘텐츠가 없습니다. 이미지·영상 생성 화면에서 저장하세요.</p>'}</div>`;
}
function addLib(it) {
  const tm = ymd(new Date(today().getTime() + 864e5));
  S.lib.unshift({ id: Date.now() + '' + Math.floor(Math.random() * 99), date: ymd(today()), up: tm, status: '예약', ...it }); save(); toast('라이브러리에 저장 · 익일(' + tm + ') 업로드 예약');
}
function tickUploads() { let ch = false; S.lib.forEach(x => { if (x.status === '예약' && x.up <= ymd(today()) && x.date < ymd(today())) { x.status = '업로드 완료(모의)'; ch = true; } }); if (ch) save(); }

// ---------- 3. 소셜 ----------
function vCal() {
  const y = CAL.getFullYear(), m = CAL.getMonth(), first = new Date(y, m, 1).getDay(), days = new Date(y, m + 1, 0).getDate();
  const evs = S.events.filter(e => e.d.startsWith(y + '-' + String(m + 1).padStart(2, '0')));
  let cells = ['일', '월', '화', '수', '목', '금', '토'].map(d => `<div class="h">${d}</div>`).join('') + '<div style="border:0;background:none"></div>'.repeat(first);
  for (let d = 1; d <= days; d++) { const ds = y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0'); cells += `<div>${d}${evs.filter(e => e.d === ds).map(e => `<span class="ev" title="${esc(e.t)}" data-act="evdel" data-id="${e.id}">${esc(e.ch)} ${esc(e.t)}</span>`).join('')}</div>`; }
  const comp = S.competitors.map(c => c.name);
  const sug = SEASONS.filter(s => s[0] === m + 1 || s[0] === (m + 2 > 12 ? 1 : m + 2)).concat(SEASONS.filter(s => s[0] === ((m + 2) % 12) + 1)).slice(0, 3);
  return `<div class="card"><div class="row"><button class="btn sm" data-act="calp">◀</button><b>${y}년 ${m + 1}월 콘텐츠 캘린더</b><button class="btn sm" data-act="caln">▶</button><span class="muted">(일정 클릭 시 삭제)</span></div><div class="cal" style="margin-top:10px">${cells}</div></div>
  <div class="grid g2"><div class="card"><h3>일정 추가</h3><form class="list" data-form="evadd"><div class="row"><input type="date" id="e_d" value="${ymd(today())}" style="width:auto"><select id="e_c" style="width:auto"><option>네이버 블로그</option><option>카카오톡</option><option>인스타그램</option><option>스토어</option></select></div><input id="e_t" placeholder="콘텐츠/캠페인 제목" required><button class="btn primary">추가</button></form></div>
  <div class="card"><h3>AI 시즌별 소재 전략 추천</h3><div class="list">${sug.map(s => `<div class="item"><b>${s[0]}월 · ${s[1]}</b><span>${s[2]}</span><span class="muted">키워드: ${esc(brandKwOpts().slice(0, 2).join(', '))}${comp.length ? ' / 경쟁사 참고: ' + esc(comp.slice(0, 2).join(', ')) : ''}</span><div><button class="btn sm" data-act="evsug" data-m="${s[0]}" data-t="${esc(s[1])}">캘린더에 추가</button></div></div>`).join('')}</div><p class="note">경쟁사·트렌드 크롤링 결과 연동 시 추천이 자동 갱신됩니다(현재 규칙 기반).</p></div></div>`;
}
function inboxMsgs() {
  const r = rng('inbox' + curBrand()), ch = ['인스타 댓글', '인스타 DM', '블로그 댓글'], txt = ['제품 결함이 있어요 교환 부탁드립니다', '매장 직원이 불친절했어요', '배송이 지연되고 있는데 언제 오나요?', '디자인 너무 예뻐요 재입고 언제인가요?', '가격이 부담되는데 할인 계획 있나요?', '설치 만족합니다 감사해요', '환불하고 싶습니다 소비자원에 신고할게요', '체험존 운영시간이 궁금합니다'];
  return Array.from({ length: 12 }, (_, i) => { const t = pick(r, txt), urgent = /결함|불친절|지연|환불|소비자원/.test(t); return { id: 'm' + i, ch: pick(r, ch), user: '@user' + Math.floor(r() * 9000), t, urgent, pos: /예뻐|만족|감사/.test(t), who: S.assignees[i % S.assignees.length] }; });
}
function vInbox() {
  const ms = inboxMsgs(), f = sub('inf', 'all');
  const list = ms.filter(m => f === 'all' || (f === 'urgent' && m.urgent));
  return `<div class="card"><h3>통합 수신함 (인스타 댓글/DM · 블로그 댓글)</h3>${tabs('inf', [['all', '전체'], ['urgent', '긴급 VOC']], f)}
  <div class="list" style="margin-top:10px">${list.map(m => { const st = S.inboxState[m.id]; return `<div class="item"><div class="row"><span class="tag">${m.ch}</span><b>${m.user}</b><span class="tag ${m.urgent ? 'bad' : m.pos ? 'ok' : ''}">${m.urgent ? '클레임/긴급' : m.pos ? '긍정' : '중립'}</span><span class="muted">담당: ${m.urgent ? m.who + ' (자동 할당)' : '-'}</span>${st ? `<span class="tag ok">${st}</span>` : ''}</div><span>${esc(m.t)}</span>${m.urgent && !st ? `<div class="row"><button class="btn sm" data-act="notify" data-id="${m.id}" data-ch="Slack">Slack 알림</button><button class="btn sm" data-act="notify" data-id="${m.id}" data-ch="카카오톡">카카오톡 알림</button></div>` : ''}</div>`; }).join('')}</div></div>
  <div class="card"><h3>알림 발송 기록</h3>${S.noti.length ? S.noti.slice(0, 8).map(n => `<div class="note">${n}</div>`).join('') : '<p class="muted">없음</p>'}<p class="note">실제 알림은 관리 › 알림 연동에 Slack Webhook · 카카오 알림톡 키를 설정한 서버에서 발송합니다. 여기서는 기록만 남깁니다.</p></div>`;
}
function vReport() {
  const b = curBrand(), r = rng('rep' + b), rows = ['네이버 블로그', '카카오톡', '인스타그램'].map(c => ({ c, reach: Math.floor(20000 + r() * 90000), save: Math.floor(300 + r() * 2500), share: Math.floor(100 + r() * 900), cm: Math.floor(80 + r() * 700), cp: Math.floor(40 + r() * 400), link: Math.floor(200 + r() * 2200) }));
  const best = rows.slice().sort((a, b2) => b2.cp - a.cp)[0], tot = sum(rows, x => x.reach);
  return `<div class="card"><h3>월간 성과 리포트 — ${esc(brandName(b))} · 2026년 11월</h3>${table(['채널', '도달', '저장', '공유', '댓글', 'O2O 쿠폰 전환', '링크 클릭'], rows.map(x => [x.c, fmt(x.reach), fmt(x.save), fmt(x.share), fmt(x.cm), fmt(x.cp), fmt(x.link)]))}
  <h4>AI 인사이트 · 차월 채널 성장 전략</h4><div class="list"><div class="item">총 도달 ${fmt(tot)}. 쿠폰 전환 최고 채널은 <b>${best.c}</b> (${fmt(best.cp)}건) — 12월 예산·게시 빈도를 우선 배분.</div><div class="item">저장·공유 비율이 높은 포맷(카드뉴스 4컷)을 주 2회로 확대하고, 연말 선물 키워드와 결합.</div><div class="item">댓글 문의가 많은 주제(재입고·운영시간)는 고정 FAQ 게시물로 선제 대응.</div></div>
  <div class="row" style="margin-top:10px"><button class="btn primary" data-act="print">PDF로 저장 / 인쇄</button></div><p class="note">매 월초 자동 생성은 채널 API(Meta Graph, 네이버) 연동 후 서버 스케줄러로 구현합니다. 현재 수치는 샘플입니다.</p></div>`;
}
function vComp() {
  const cs = S.competitors, sel = sub('cmp', cs[0] ? cs[0].name : '');
  if (!cs.length) return '<div class="card"><p>등록된 경쟁사가 없습니다. <b>관리 › 경쟁사 링크</b>에서 등록하세요 (최대 10개).</p></div>';
  const c = cs.find(x => x.name === sel) || cs[0], r = rng('cmp' + c.name);
  const ads = Array.from({ length: 5 }, (_, i) => ({ ch: pick(r, ['Meta 광고', 'Google 광고', '인스타 피드', '유튜브 쇼츠']), hook: pick(r, ['체험 예약 유도', '리뷰 인용형', '비교 소구형', '시즌 선물형', '브랜드 스토리형']), start: '2026-' + String(8 + Math.floor(r() * 4)).padStart(2, '0') + '-' + String(1 + Math.floor(r() * 27)).padStart(2, '0'), days: Math.floor(5 + r() * 60) })).sort((a, b) => b.days - a.days);
  return `<div class="card"><h3>경쟁사 모니터링</h3>${tabs('cmp', cs.map(x => [x.name, x.name]), c.name)}
  <div class="row" style="margin:10px 0"><a class="btn sm" target="_blank" rel="noopener" href="https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=KR&q=${encodeURIComponent(c.name)}">Meta 광고 라이브러리 열기</a><a class="btn sm" target="_blank" rel="noopener" href="https://adstransparency.google.com/?region=KR">Google 광고 투명성 센터 열기</a>${c.url ? `<a class="btn sm" target="_blank" rel="noopener" href="${esc(c.url)}">경쟁사 링크</a>` : ''}</div>
  <h4>수집된 소재 (샘플 · 게재 기간 순 = 오래 집행된 소재가 검증된 소재)</h4>${table(['매체', '소구 유형', '게재 시작', '집행 일수'], ads.map(a => [a.ch, a.hook, a.start, a.days + '일']))}
  <h4>차별화 제안</h4><div class="item">${esc(c.name)}는 ${ads[0].hook} 소재를 장기 집행 중 → 우리는 <b>실사용 후기 + 매장 청음 O2O</b> 소구로 차별화하고, ${ads[1].hook}은 시즌 소재로 맞대응.</div></div>`;
}

// ---------- 4. 인플루언서 (인스타그램 발굴 → 컨택 → 시딩 CRM) ----------
const IGSTATUS = ['후보', '컨택 대기', '컨택함', '회신 받음', '협의중', '확정', '게시 완료', '거절/무응답'];
const DEFTPL = {
  dm: '안녕하세요 {name}님, {brand} 마케팅을 맡고 있는 위플랫폼입니다.\n{hook}\n{offer} 협업을 제안드리고 싶어 연락드렸어요. 관심 있으시면 편하신 방법(DM/이메일)으로 상세 안내 드리겠습니다. 바쁘신 중에 읽어주셔서 감사합니다.',
  subject: '[{brand}] {name}님께 협업 제안드립니다',
  body: '안녕하세요 {name}님,\n\n{brand} 마케팅을 맡고 있는 위플랫폼입니다.\n{hook}\n\n{offer} 협업을 제안드리고자 합니다.\n- 제공: 제품 체험 및 소정의 진행 조건 (협의)\n- 일정/가이드라인: 회신 주시면 제안서를 보내드립니다.\n\n검토 부탁드립니다. 감사합니다.\n위플랫폼 드림',
};
const OFFER = { 리뷰: '제품 체험 후 리뷰 콘텐츠', 공동구매: '공동구매 진행', PPL: '유료 광고(PPL) 콘텐츠' };
const tpl = () => ({ ...DEFTPL, ...(S.tpl || {}) });
function parseHandle(s) { const m = String(s).match(/instagram\.com\/([A-Za-z0-9._]+)/i) || String(s).trim().match(/^@?([A-Za-z0-9._]{2,30})/); const u = m && m[1].replace(/^@/, ''); return u && !['p', 'reel', 'explore', 'stories', 'tv'].includes(u.toLowerCase()) ? u : null; }
function fillTpl(t, r) {
  const brand = brandName(r.b), recent = (r.recent || [])[0], hook = recent && recent.cap ? `최근 올리신 “${recent.cap.replace(/\s+/g, ' ').slice(0, 30)}…” 게시물을 인상 깊게 봤습니다.` : '평소 올리시는 콘텐츠를 잘 보고 있습니다.';
  return t.replace(/\{name\}/g, r.name || '@' + r.u).replace(/\{brand\}/g, brand).replace(/\{hook\}/g, hook).replace(/\{offer\}/g, OFFER[r.goal] || OFFER['리뷰']);
}
function iScore(r, goal) {
  const fit = goal === 'PPL' ? Math.min(1, r.followers / 200000) : (r.followers >= 5000 && r.followers <= 150000 ? 1 : Math.max(.2, 1 - Math.abs(Math.log10((r.followers || 1) / 40000)) / 1.5));
  const er = Math.min(1, (r.er || 0) / .05), act = Math.min(1, (r.posts30 || 0) / 10);
  const brandWords = (S.brands.find(b => b.id === r.b) || { kw: [] }).kw, txt = (r.bio || '') + ' ' + (r.captions || ''), hit = brandWords.some(k => txt.includes(k)) || (r.cat && /오디오|음향|스피커|인테리어|테크|가전|하이파이/.test(r.cat + ' ' + txt));
  const w = { 리뷰: [.35, .2, .15, .2, .1], 공동구매: [.25, .3, .15, .15, .15], PPL: [.2, .35, .1, .15, .2] }[goal] || [.3, .25, .15, .2, .1];
  return Math.round((w[0] * er + w[1] * fit + w[2] * act + w[3] * (hit ? 1 : .3) + w[4] * (r.email ? 1 : .4)) * 100);
}
const igUrl = u => 'https://www.instagram.com/' + encodeURIComponent(u) + '/';
const tagOf = s => String(s).replace(/\s+/g, '');
function curInfl() { return (S.influencers || []).filter(r => curBrand() === 'all' || r.b === curBrand()); }
function vIfind() {
  const goal = sub('ig', '리뷰'), min = +sub('im', 0), kws = [...new Set([...brandKwOpts(), ...(sub('ik', '') ? [sub('ik', '')] : [])])], sfx = ['리뷰', '추천', '후기', '언박싱', '협찬'];
  const bsel = curBrand() === 'all' ? S.brands[0].id : curBrand(), list = curInfl().map(r => ({ ...r, score: iScore(r, goal) })).filter(r => r.followers >= min).sort((a, b) => b.score - a.score);
  const igOk = MODE === 'server' && S.apis && S.apis.instagram;
  const ht = SUB.ht;
  return `<div class="card"><h3>① 후보 찾기 — 인스타그램 검색 워크벤치</h3>
  <p class="note">인스타그램은 계정을 자유 검색하는 공식 API가 없습니다. 아래 검색 링크로 <b>해시태그·구글·네이버</b>에서 계정을 찾고, 찾은 계정은 ②에서 핸들만 붙여넣어 등록하세요. 등록하면 팔로워·참여율·게시 빈도·이메일을 자동 분석합니다${igOk ? '' : ' (자동 분석은 서버에 인스타그램 연동 키가 설정되면 켜집니다 — 지금은 수동 입력)'}.</p>
  <form class="row" data-form="ikw"><input id="ikw" placeholder="키워드 추가 (예: 하이파이, 홈카페)" value="${esc(sub('ik', ''))}" style="max-width:280px"><button class="btn">검색어 만들기</button><label class="inline">목적<select data-sel="ig">${['리뷰', '공동구매', 'PPL'].map(g => `<option ${g === goal ? 'selected' : ''}>${g}</option>`).join('')}</select></label></form>
  ${table(['검색어', '인스타 해시태그', '구글(인스타 한정)', '네이버', '인기게시물(API)'], kws.flatMap(k => sfx.map(s => { const q = k + ' ' + s, tag = tagOf(k + s); return [esc(q), `<a target="_blank" rel="noopener" href="https://www.instagram.com/explore/tags/${encodeURIComponent(tag)}/">#${esc(tag)}</a>`, `<a target="_blank" rel="noopener" href="https://www.google.com/search?q=${encodeURIComponent('site:instagram.com ' + q)}">검색</a>`, `<a target="_blank" rel="noopener" href="https://search.naver.com/search.naver?query=${encodeURIComponent(q + ' 인스타그램')}">검색</a>`, igOk ? `<button class="btn sm" data-act="htfetch" data-t="${esc(tag)}">가져오기</button>` : '<span class="muted">-</span>']; })).slice(0, 20))}
  ${ht ? `<h4>#${esc(ht.tag)} 인기 게시물 (계정은 링크를 열어 확인 → 핸들 입력)</h4>${table(['게시물', '좋아요', '댓글', '내용', '핸들 입력 후 등록'], ht.rows.map((p, i) => [`<a target="_blank" rel="noopener" href="${esc(p.url)}">열기</a>`, fmt(p.likes), fmt(p.comments), esc(p.cap), `<input id="hh${i}" placeholder="@핸들" style="width:130px"> <button class="btn sm" data-act="hadd" data-i="${i}">등록</button>`]))}` : ''}</div>
  <div class="card"><h3>② 후보 등록 — 핸들/링크 붙여넣기</h3>
  <form class="list" data-form="igadd"><textarea id="igtxt" placeholder="한 줄에 한 명. @핸들, 인스타 URL 모두 가능. 이메일을 알면 뒤에 쉼표로 (예: @sound_lab, hello@mail.com)"></textarea>
  <div class="row"><label class="inline">브랜드 <select id="igb">${S.brands.map(b => `<option value="${b.id}" ${b.id === bsel ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label><label class="inline">분야 <input id="igc" placeholder="예: 오디오/인테리어" style="width:160px"></label><button class="btn primary">등록 + 분석</button></div></form></div>
  <div class="card"><h3>③ 후보 리스트 — 매칭점수순 (${list.length}명)</h3>
  <div class="row"><label class="inline">최소 팔로워<select data-sel="im">${[0, 5000, 10000, 50000, 100000].map(g => `<option value="${g}" ${g === min ? 'selected' : ''}>${fmt(g)}</option>`).join('')}</select></label></div>
  ${list.length ? `<div class="tbl-w"><table><thead><tr><th>계정</th><th>분야</th><th>팔로워</th><th>참여율(%)</th><th>월 게시</th><th>이메일</th><th>점수</th><th>상태</th><th></th></tr></thead><tbody>${list.map(r => `<tr><td class="l"><a target="_blank" rel="noopener" href="${igUrl(r.u)}">@${esc(r.u)}</a>${r.name ? `<br><small class="muted">${esc(r.name)}</small>` : ''}${r.err ? `<br><small class="dn" title="${esc(r.err)}">자동 분석 불가 → 수동 입력</small>` : ''}</td><td><input data-act="ifield" data-id="${r.id}" data-f="cat" value="${esc(r.cat || '')}" style="width:110px"></td><td><input type="number" data-act="ifield" data-id="${r.id}" data-f="followers" value="${r.followers || ''}" style="width:90px"></td><td><input type="number" step="0.1" data-act="ifield" data-id="${r.id}" data-f="er" value="${r.er ? (r.er * 100).toFixed(2) : ''}" style="width:70px"></td><td><input type="number" data-act="ifield" data-id="${r.id}" data-f="posts30" value="${r.posts30 ?? ''}" style="width:56px"></td><td><input data-act="ifield" data-id="${r.id}" data-f="email" value="${esc(r.email || '')}" style="width:170px"></td><td><b>${r.score}</b></td><td>${esc(r.status)}</td><td>${igOk ? `<button class="btn sm" data-act="ireen" data-id="${r.id}">분석 갱신</button> ` : ''}${r.status === '후보' ? `<button class="btn sm primary" data-act="iqueue" data-id="${r.id}">컨택 대기로</button> ` : ''}<button class="btn sm" data-act="idel" data-id="${r.id}">삭제</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">후보가 없습니다. ①에서 찾은 계정을 ②에 붙여넣어 등록하세요.</p>'}
  <p class="note">참여율 = 최근 게시물 평균(좋아요+댓글) ÷ 팔로워. 점수는 목적(${goal})별 가중치로 참여율·팔로워 적합도·게시 빈도·브랜드 관련성·연락 가능 여부를 합산합니다. 인스타 정책상 가짜 팔로워 비율은 제공되지 않으므로, 참여율이 비정상적으로 낮거나 댓글이 거의 없는 계정은 프로필을 직접 확인하세요.</p></div>`;
}
function vIcamp() {
  const T = ymd(today()), all = curInfl().filter(r => r.status !== '후보'), st = sub('ist', '컨택 대기'), t = tpl();
  const due = all.filter(r => ['컨택함', '회신 받음', '협의중'].includes(r.status) && r.next && r.next <= T);
  const list = all.filter(r => r.status === st);
  const cnt = s => all.filter(r => r.status === s).length;
  const card = r => {
    const dm = fillTpl(t.dm, r), subj = fillTpl(t.subject, r), body = fillTpl(t.body, r);
    return `<div class="item"><div class="row"><b><a target="_blank" rel="noopener" href="${igUrl(r.u)}" data-act="ilog" data-id="${r.id}" data-m="프로필 열람">@${esc(r.u)}</a></b><small class="muted">팔로워 ${fmt(r.followers || 0)} · 참여율 ${pct(r.er || 0, 2)} · 점수 ${iScore(r, r.goal || '리뷰')}</small><span class="tag">${esc(brandName(r.b))}</span></div>
    <div class="row"><label class="inline">목적<select data-act="igoal" data-id="${r.id}">${['리뷰', '공동구매', 'PPL'].map(g => `<option ${g === (r.goal || '리뷰') ? 'selected' : ''}>${g}</option>`).join('')}</select></label><label class="inline">상태<select data-act="ist" data-id="${r.id}">${IGSTATUS.map(s => `<option ${s === r.status ? 'selected' : ''}>${s}</option>`).join('')}</select></label><label class="inline">다음 연락일<input type="date" data-act="inext" data-id="${r.id}" value="${r.next || ''}" style="width:auto"></label></div>
    <div class="row"><button class="btn sm primary" data-act="icopy" data-id="${r.id}">DM 문구 복사</button><a class="btn sm" target="_blank" rel="noopener" href="${igUrl(r.u)}" data-act="ilog" data-id="${r.id}" data-m="DM 보내러 프로필 열기">프로필 열어 DM 보내기</a>${r.email ? `<a class="btn sm" href="mailto:${esc(r.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}" data-act="ilog" data-id="${r.id}" data-m="제안 메일 열기(${esc(r.email)})">제안 메일 쓰기</a>` : '<span class="muted">이메일 없음 → DM으로 컨택</span>'}${r.status === '컨택 대기' ? `<button class="btn sm" data-act="isent" data-id="${r.id}">발송 완료 처리 (3일 후 팔로업)</button>` : ''}</div>
    <textarea data-act="inote" data-id="${r.id}" placeholder="메모 (조건·회신 내용 등)" style="min-height:44px">${esc(r.note || '')}</textarea>
    ${(r.log || []).length ? `<details><summary class="muted">컨택 기록 ${r.log.length}건</summary>${r.log.slice().reverse().map(l => `<div class="note">${esc(l.t)} — ${esc(l.m)}</div>`).join('')}</details>` : ''}</div>`;
  };
  return `<div class="card"><h3>컨택 · 시딩 관리 (CRM)</h3>
  <div class="kpis">${IGSTATUS.slice(1).map(s => `<div class="kpi"><small>${s}</small><b>${cnt(s)}</b></div>`).join('')}</div></div>
  ${due.length ? `<div class="card bad-box"><h3>오늘 팔로업 (${due.length})</h3>${due.map(r => `<div class="row"><b>@${esc(r.u)}</b><span>${esc(r.status)} · 예정 ${r.next}</span><button class="btn sm" data-act="ifollow" data-id="${r.id}">팔로업 완료(3일 후 재알림)</button></div>`).join('')}</div>` : ''}
  <div class="card"><div class="row">${tabs('ist', IGSTATUS.slice(1).map(s => [s, `${s} (${cnt(s)})`]), st)}</div><div class="list" style="margin-top:10px">${list.map(card).join('') || '<p class="muted">해당 상태의 계정이 없습니다. 발굴 화면에서 “컨택 대기로”를 눌러 보내세요.</p>'}</div></div>
  <details class="card"><summary><b>메시지 템플릿 편집</b> <span class="muted">({name} {brand} {hook} {offer} 사용 가능)</span></summary><div class="list" style="margin-top:10px"><label>DM<textarea data-act="itpl" data-k="dm" style="min-height:110px">${esc(t.dm)}</textarea></label><label>메일 제목<input data-act="itpl" data-k="subject" value="${esc(t.subject)}"></label><label>메일 본문<textarea data-act="itpl" data-k="body" style="min-height:140px">${esc(t.body)}</textarea></label></div>
  <p class="note">인스타 DM은 정책상 일괄 자동 발송이 불가능합니다(스팸 제재 위험). 문구는 자동 개인화되어 복사되며 하루 20~30건 이내로 직접 보내세요. 이메일이 있는 계정은 메일이 더 안전하고 회신율이 높습니다.</p></details>`;
}
function vIugc() {
  const tag = sub('ugct', '#' + (brandName(curBrand()).replace(/[^\w가-힣]/g, '') || '브랜드')), r = rng('ugc' + tag);
  const posts = Array.from({ length: 8 }, (_, i) => ({ id: 'u' + i, user: '@fan' + Math.floor(r() * 9000), t: pick(r, ['오늘 도착! 소리가 미쳤어요 ' + tag, '거실이 달라졌어요 ' + tag, '선물 받았는데 너무 좋아요 ' + tag, '매장에서 청음했는데 감동 ' + tag]), likes: Math.floor(r() * 1500) })).sort((a, b) => b.likes - a.likes);
  return `<div class="card"><h3>UGC 수집 · 모니터링</h3><form class="row" data-form="ugcq"><input id="ugcq" value="${esc(tag)}" style="max-width:260px"><button class="btn primary">해시태그/키워드 수집</button></form>
  <div class="list" style="margin-top:10px">${posts.map((p, i) => { const st = S.ugc[p.id] || {}; return `<div class="item"><div class="row"><b>${p.user}</b><small class="muted">♥ ${fmt(p.likes)}</small>${i < 2 ? '<span class="tag ok">베스트 후보</span>' : ''}${st.consent ? `<span class="tag ${st.consent === '동의' ? 'ok' : 'warn'}">${st.consent}</span>` : ''}${st.best ? '<span class="tag ok">베스트 선별</span>' : ''}</div><span>${esc(p.t)}</span><div class="row"><button class="btn sm" data-act="ugcask" data-id="${p.id}">리그램·2차 활용 동의 요청</button><button class="btn sm" data-act="ugcok" data-id="${p.id}">동의 처리(모의)</button><button class="btn sm" data-act="ugcbest" data-id="${p.id}">베스트 선별</button></div></div>`; }).join('')}</div></div>`;
}

// ---------- 5. 평판 ----------
function vRep() {
  const b = curBrand(), r = rng('rp' + b), rv = REVIEWS(b), br = sub('rb', '전체');
  const days = Array.from({ length: 30 }, (_, i) => { const p = 40 + r() * 30 + i * .3, n = 15 + r() * 20 + (i > 24 ? i - 24 : 0) * 3; return (p - n) / (p + n); });
  const base = rng('al' + b), alerts = NEG_KW.map(k => { const avg = 4 + base() * 6, now = Math.floor(avg * (0.6 + base() * 2.6)); return { k, avg, now, hit: now >= avg * S.thr }; });
  const filtered = rv.filter(x => br === '전체' || x.branch === br), pos = filtered.filter(x => x.pos).sort((a, b2) => b2.likes - a.likes);
  const MAN = { '결함': '1) 접수 즉시 사과·교환 안내 2) 불량 사진 수집 3) 제조사 품질팀 에스컬레이션', '지연': '1) 현재 위치·예상 도착일 안내 2) 보상 정책 확인 3) 공지/FAQ 게시', '불친절': '1) 해당 지점 사실 확인 2) 고객 직접 연락·사과 3) 응대 교육', '가격': '1) 가치 소구 콘텐츠 강화 2) 분할결제 안내', 'A/S': '1) A/S 접수·소요 기간 안내 2) 대체품 제공 검토', '배송 늦음': '1) 택배사 조회 안내 2) 사과 쿠폰 검토', '연결 끊김': '1) 펌웨어·연결 가이드 링크 안내 2) 원격 상담', '재고': '1) 입고 일정 공지 2) 재입고 알림 신청 안내' };
  return `<div class="card"><h3>① 긍·부정 언급 추이 — 감성지수(Sentiment Score) 30일</h3><div class="row"><label>지점<select data-sel="rb">${['전체', '강남', '압구정', '판교', '부산'].map(x => `<option ${x === br ? 'selected' : ''}>${x}</option>`).join('')}</select></label><span class="muted">수집: 네이버 플레이스/블로그/카페, 인스타그램, 커뮤니티 (샘플)</span></div>${line(days, days[29] < days[0] ? 'var(--bad)' : 'var(--ok)')}<small class="muted">현재 ${days[29].toFixed(2)} (30일 전 ${days[0].toFixed(2)})</small></div>
  <div class="card"><h3>② 부정 이슈 조기 경보</h3><div class="row"><label class="inline">임계 배수(7일 평균 대비) <input type="number" min="1" step=".5" value="${S.thr}" data-act="thr" style="width:80px"></label></div>
  <div class="list" style="margin-top:10px">${alerts.map(a => `<div class="item ${a.hit ? 'bad-box' : ''}"><div class="row"><b>${a.k}</b><span>오늘 ${a.now}건 / 평균 ${a.avg.toFixed(1)}건</span>${a.hit ? '<span class="tag bad">경보</span>' : '<span class="tag ok">정상</span>'}</div>${a.hit ? `<span>대응 매뉴얼(초안): ${MAN[a.k]}</span>` : ''}</div>`).join('')}</div></div>
  <div class="card"><h3>③ 고품질 긍정 리뷰 → 위젯 · 카드뉴스</h3><div class="list">${pos.slice(0, 4).map(x => `<div class="item"><span>“${esc(x.text)}”</span><small class="muted">${x.src} · ${x.branch} · ♥ ${x.likes}</small><div class="row"><button class="btn sm" data-act="revcard" data-t="${esc(x.text)}">카드뉴스 PNG</button><button class="btn sm" data-act="revwidget" data-t="${esc(x.text)}">위젯 HTML 복사</button></div></div>`).join('') || '<p class="muted">없음</p>'}</div></div>`;
}

// ---------- 6. 관리 ----------
function vAdmin() {
  const b = S.brands, sb = sub('ab', b[0].id), cur = b.find(x => x.id === sb) || b[0];
  const API = [['naver', '네이버 (검색광고·블로그)'], ['google', 'Google Ads'], ['meta', 'Meta (Graph / 광고)'], ['ga4', 'GA4'], ['higgs', '힉스필드 (이미지·영상 생성)'], ['slack', 'Slack Webhook'], ['kakao', '카카오 알림톡']];
  return `<div class="grid g2"><div class="card"><h3>① 브랜드 등록</h3>${b.map(x => `<div class="row"><b>${esc(x.name)}</b>${DEFAULT_BRANDS.some(d => d.id === x.id) ? '' : `<button class="btn sm" data-act="brdel" data-id="${x.id}">삭제</button>`}</div>`).join('')}<form class="row" data-form="bradd"><input id="bn" placeholder="브랜드명 (예: Bose)" required><button class="btn primary">등록</button></form></div>
  <div class="card"><h3>② API 연동</h3><p class="note">비밀 키는 이 화면에 저장하지 않습니다. 서버 환경변수로 설정하고, 여기서는 연동 상태만 표시합니다. (OAuth/키 교환은 백엔드 구현 필요)</p>${API.map(([k, l]) => `<div class="row"><span style="width:200px">${l}</span><button class="btn sm ${S.apis[k] ? 'on' : ''}" data-act="api" data-k="${k}">${S.apis[k] ? '연동됨' : '연동 대기'}</button></div>`).join('')}</div></div>
  <div class="card"><h3>③ 플랫폼 등록 · ④ 핵심 키워드 — ${tabs('ab', b.map(x => [x.id, x.name]), cur.id)}</h3>
  <div class="grid g2"><div class="list"><h4>채널 링크 (자동화 업로드 대상)</h4>${['website', ...CONTENT_PLATFORMS].map(p => `<label>${p}<input data-act="plat" data-b="${cur.id}" data-p="${p}" value="${esc((S.platforms[cur.id] || {})[p] || '')}" placeholder="https://"></label>`).join('')}</div>
  <div class="list"><h4>핵심 키워드</h4><div class="row">${cur.kw.map((k, i) => `<span class="tag">${esc(k)} <a data-act="kwdel" data-b="${cur.id}" data-i="${i}" style="cursor:pointer">✕</a></span>`).join('')}</div><form class="row" data-form="kwadd" data-b="${cur.id}"><input id="nk" placeholder="키워드 추가" required><button class="btn primary">추가</button></form>
  <h4>계정 연동 (자동 업로드 매체)</h4><div class="row">${['메타', '유튜브', '틱톡', 'X'].map(p => `<button class="btn sm ${S.social[p] ? 'on' : ''}" data-act="soc" data-p="${p}">${p} ${S.social[p] ? '연동됨' : '로그인 연동'}</button>`).join('')}</div><p class="note">현재는 연동 상태 토글(모의)입니다. 실제 로그인 연동은 각 매체 OAuth 구현 단계입니다.</p></div></div></div>
  ${MODE === 'server' ? `<div class="card"><h3>광고 계정 연동 · 지표 수집</h3><p class="note">매체 토큰·키는 서버 환경변수로 설정하고, 여기서는 브랜드별 계정 ID만 입력합니다. 6시간마다 최근 7일을 자동 갱신합니다.</p>${S.brands.map(b => `<div class="row"><b style="width:190px">${esc(b.name)}</b>${[['meta', 'Meta 광고계정 ID (act_…)'], ['naver', '네이버 검색광고 고객 ID'], ['google', 'Google Ads 고객 ID']].map(([k, ph]) => `<input style="max-width:210px" placeholder="${ph}" data-act="acct" data-b="${b.id}" data-k="${k}" value="${esc((S.adAccounts[b.id] || {})[k] || '')}">${(ADS_STATUS[b.id + '/' + k] || {}).ok === false ? `<span class="tag bad" title="${esc(ADS_STATUS[b.id + '/' + k].error)}">실패</span>` : ADS_STATUS[b.id + '/' + k] ? `<span class="tag ok">${ADS_STATUS[b.id + '/' + k].rows}행</span>` : ''}`).join('')}</div>`).join('')}<div class="row" style="margin-top:8px"><button class="btn primary" data-act="adsync">지금 수집 (최근 90일)</button></div></div>` : ''}
  <div class="card"><h3>⑤ 경쟁사 링크 (최대 10개)</h3>${S.competitors.map((c, i) => `<div class="row"><b>${esc(c.name)}</b><span class="muted">${esc(c.url)}</span><button class="btn sm" data-act="cdel" data-i="${i}">삭제</button></div>`).join('')}<form class="row" data-form="cadd"><input id="cn" placeholder="경쟁사명" required style="max-width:200px"><input id="cu" placeholder="https://… (광고 투명성 센터/SNS 링크)" style="max-width:380px"><button class="btn primary">추가 (${S.competitors.length}/10)</button></form></div>
  <div class="card"><h3>데이터 초기화</h3><button class="btn" data-act="reset">로컬 데이터 초기화</button></div>`;
}

// ---------- 라우팅/렌더 ----------
const VIEWS = { dash: vDash, img: vImg, vid: vVid, lib: vLib, cal: vCal, inbox: vInbox, report: vReport, comp: vComp, ifind: vIfind, icamp: vIcamp, iugc: vIugc, rep: vRep, admin: vAdmin };
function render() {
  if (USER.role === 'client' && PAGE === 'admin') PAGE = 'dash';
  const bs = USER.role === 'client' ? S.brands.filter(b => USER.brands.includes(b.id)) : S.brands;
  if (!bs.some(b => b.id === S.sel) && !(S.sel === 'all' && USER.role === 'staff')) S.sel = bs[0].id;
  $('#brandSel').innerHTML = (USER.role === 'staff' ? '<option value="all">전체 브랜드</option>' : '') + bs.map(b => `<option value="${b.id}" ${b.id === S.sel ? 'selected' : ''}>${esc(b.name)}</option>`).join('');
  $('#brandSel').value = S.sel;
  $('#nav').innerHTML = NAV.map(([k, l, role]) => k === 'grp' ? (role && USER.role !== role ? '' : `<div class="grp">${l}</div>`) : (k === 'admin' && USER.role !== 'staff' ? '' : `<a data-act="go" data-p="${k}" class="${k === PAGE ? 'on' : ''}">${l}</a>`)).join('');
  $('#crumb').textContent = TITLES[PAGE]; $('#who').textContent = USER.name;
  $('#view').innerHTML = VIEWS[PAGE]();
}
function go(p) { PAGE = p; location.hash = p; render(); scrollTo(0, 0); }

const ACT = {
  go: e => go(e.dataset.p), print: () => print(), logout: async () => { sessionStorage.removeItem('wps_u'); if (MODE === 'server') await api('logout', { method: 'POST' }).catch(() => { }); location.reload(); },
  sub: e => { SUB[e.dataset.k] = e.dataset.v; if (e.dataset.k === 'period') { S.period = e.dataset.v; save(); } render(); },
  kwclear: () => { SUB.kwq = ''; SUB.kwReal = null; render(); },
  mkimg: mkImg, mkvid: mkVid, savevid: () => { VID && addLib({ type: '영상', title: VID.title, thumb: VID.thumb }); render0(); },
  dlimg: () => IMG_CUTS && IMG_CUTS.forEach((c, i) => dlCanvas(c, `cardnews-${i + 1}.png`)),
  saveimg: e => { if (!IMG_CUTS) return; if (e.dataset.warn && !confirm('정책 검수에서 경고가 있습니다. 그래도 저장할까요?')) return; addLib({ type: '이미지 4컷', title: IMG_CUTS.meta.title, thumb: thumb(IMG_CUTS[0]) }); },
  liblater: e => { const x = S.lib.find(i => i.id === e.dataset.id); x.up = ymd(new Date(new Date(x.up).getTime() + 864e5)); x.status = '예약'; save(); render(); },
  libdel: e => { S.lib = S.lib.filter(i => i.id !== e.dataset.id); save(); render(); },
  calp: () => { CAL = new Date(CAL.getFullYear(), CAL.getMonth() - 1, 1); render(); }, caln: () => { CAL = new Date(CAL.getFullYear(), CAL.getMonth() + 1, 1); render(); },
  evdel: e => { S.events = S.events.filter(x => x.id !== e.dataset.id); save(); render(); },
  evsug: e => { S.events.push({ id: 'e' + Date.now(), d: ymd(new Date(CAL.getFullYear(), +e.dataset.m - 1, 15)), ch: '인스타그램', t: e.dataset.t }); save(); toast('추가됨'); render(); },
  notify: e => { const m = inboxMsgs().find(x => x.id === e.dataset.id); S.noti.unshift(`${new Date().toLocaleTimeString('ko-KR')} [${e.dataset.ch}] ${m.who}에게 긴급 VOC 알림 — ${m.t}`); S.inboxState[m.id] = e.dataset.ch + ' 알림 완료'; if (MODE === 'server') api('notify', { method: 'POST', body: { channel: e.dataset.ch, text: `[긴급 VOC] ${m.who} 담당 — ${m.ch} ${m.user}: ${m.t}` } }).then(() => toast(e.dataset.ch + ' 실제 발송 완료'), er => toast(e.dataset.ch + ' 발송 불가: ' + er.message + ' (기록만 저장)')); save(); render(); },
  addcamp: e => { const x = INFL.find(i => i.id == e.dataset.id); if (S.camps.some(c => c.iid == x.id)) return toast('이미 추가됨'); S.camps.push({ id: 'c' + Date.now(), iid: x.id, name: x.name, goal: e.dataset.g, step: 0, due: ymd(new Date(today().getTime() + 14 * 864e5)), log: [`${x.name} 제안서 발송(모의)`] }); save(); toast('캠페인에 추가'); },
  campnext: e => { const c = S.camps.find(x => x.id === e.dataset.id); c.step++; (c.log ||= []).push(`${c.name} → ${CSTEP[c.step]}`); save(); render(); },
  campdue: e => { S.camps.find(x => x.id === e.dataset.id).due = e.value; save(); render(); },
  campremind: e => { const c = S.camps.find(x => x.id === e.dataset.id); (c.log ||= []).push(`${c.name} 포스팅 일정 리마인드 발송(모의) ${new Date().toLocaleTimeString('ko-KR')}`); save(); render(); },
  ugcask: e => { (S.ugc[e.dataset.id] ||= {}).consent = '요청됨'; save(); render(); }, ugcok: e => { (S.ugc[e.dataset.id] ||= {}).consent = '동의'; save(); render(); }, ugcbest: e => { const u = (S.ugc[e.dataset.id] ||= {}); u.best = !u.best; save(); render(); },
  thr: e => { S.thr = Math.max(1, +e.value || 2); save(); render(); },
  revcard: e => { const cv = document.createElement('canvas'); drawCard(cv, 1, '“' + e.dataset.t + '”', 1080, 1920, brandName(curBrand()), '고객 리뷰'); dlCanvas(cv, 'review-card.png'); },
  revwidget: e => { const h = `<blockquote style="border-left:4px solid #2f5bea;padding:12px 16px;font:15px sans-serif">“${esc(e.dataset.t)}”<br><small>— ${esc(brandName(curBrand()))} 고객 리뷰</small></blockquote>`; navigator.clipboard?.writeText(h).then(() => toast('위젯 HTML 복사됨'), () => prompt('복사:', h)); },
  brdel: e => { S.brands = S.brands.filter(b => b.id !== e.dataset.id); save(); render(); },
  api: e => { if (MODE === 'server') return toast('서버 환경변수로 설정합니다 (studio/README.md)'); S.apis[e.dataset.k] = !S.apis[e.dataset.k]; save(); render(); },
  soc: e => { S.social[e.dataset.p] = !S.social[e.dataset.p]; save(); render(); },
  kwdel: e => { S.brands.find(b => b.id === e.dataset.b).kw.splice(+e.dataset.i, 1); save(); render(); },
  cdel: e => { S.competitors.splice(+e.dataset.i, 1); save(); render(); },
  reset: () => { if (confirm('이 브라우저에 저장된 모든 데이터를 초기화할까요?')) { localStorage.removeItem(KEY); location.reload(); } },
  acct: e => { ((S.adAccounts[e.dataset.b] ||= {})[e.dataset.k] = e.value.trim()); save(); },
  adsync: async e => { e.disabled = true; toast('수집 중… (잠시 걸릴 수 있습니다)'); try { const r = await api('ads/sync', { method: 'POST', body: { days: 90 } }); if (r.busy) toast('이미 수집 중입니다'); else toast(r.results.length ? '수집 완료: ' + r.results.map(x => x.tag + (x.ok ? ' ' + x.rows + '행' : ' 실패')).join(', ') : '수집할 계정이 없습니다 (계정 ID · 서버 키 확인)'); await reloadAds(); } catch (er) { toast('수집 실패: ' + er.message); } render(); },
  htfetch: async e => { toast('인기 게시물 조회 중…'); try { const j = await api('ig/hashtag?q=' + encodeURIComponent(e.dataset.t)); SUB.ht = { tag: e.dataset.t, rows: j.rows }; render(); } catch (er) { toast('조회 실패: ' + er.message + ' (해시태그는 7일에 30개까지 조회 가능)'); } },
  hadd: e => { const u = parseHandle($('#hh' + e.dataset.i).value); if (!u) return toast('핸들을 입력하세요'); addInfluencers('@' + u, curBrand() === 'all' ? S.brands[0].id : curBrand(), ''); },
  ifield: e => { const r = S.influencers.find(x => x.id === e.dataset.id), f = e.dataset.f; if (!r) return; r[f] = f === 'er' ? (+e.value || 0) / 100 : ['followers', 'posts30'].includes(f) ? +e.value || 0 : e.value.trim(); save(); render(); },
  idel: e => { if (!confirm('이 후보를 삭제할까요?')) return; S.influencers = S.influencers.filter(x => x.id !== e.dataset.id); save(); render(); },
  iqueue: e => { const r = S.influencers.find(x => x.id === e.dataset.id); r.status = '컨택 대기'; r.goal ||= sub('ig', '리뷰'); ilog(r, '컨택 대기로 이동'); save(); toast('컨택·시딩 관리로 이동'); render(); },
  ireen: async e => { const r = S.influencers.find(x => x.id === e.dataset.id); toast('분석 중…'); await enrich([r]); save(); render(); },
  ist: e => { const r = S.influencers.find(x => x.id === e.dataset.id); r.status = e.value; ilog(r, '상태 → ' + e.value); if (['컨택함', '회신 받음', '협의중'].includes(e.value) && !r.next) r.next = ymd(new Date(today().getTime() + 3 * 864e5)); save(); render(); },
  igoal: e => { S.influencers.find(x => x.id === e.dataset.id).goal = e.value; save(); render(); },
  inext: e => { S.influencers.find(x => x.id === e.dataset.id).next = e.value; save(); render(); },
  inote: e => { S.influencers.find(x => x.id === e.dataset.id).note = e.value; save(); },
  isent: e => { const r = S.influencers.find(x => x.id === e.dataset.id); r.status = '컨택함'; r.next = ymd(new Date(today().getTime() + 3 * 864e5)); ilog(r, '제안 발송 완료'); save(); render(); },
  ifollow: e => { const r = S.influencers.find(x => x.id === e.dataset.id); r.next = ymd(new Date(today().getTime() + 3 * 864e5)); ilog(r, '팔로업 완료'); save(); render(); },
  ilog: e => { const r = S.influencers.find(x => x.id === e.dataset.id); if (r) { ilog(r, e.dataset.m); save(); } },
  icopy: e => { const r = S.influencers.find(x => x.id === e.dataset.id), t = fillTpl(tpl().dm, r); ilog(r, 'DM 문구 복사'); save(); navigator.clipboard?.writeText(t).then(() => toast('DM 문구 복사됨 — 프로필 열어 붙여넣기'), () => prompt('복사:', t)); },
  itpl: e => { S.tpl = { ...tpl(), [e.dataset.k]: e.value }; save(); },
  plat: e => { ((S.platforms[e.dataset.b] ||= {})[e.dataset.p] = e.value); save(); },
};
const ilog = (r, m) => { (r.log ||= []).push({ t: new Date().toLocaleString('ko-KR'), m }); };
async function enrich(rs) { // 서버(Graph API)로 분석. 실패하면 수동 입력으로 남긴다
  if (MODE !== 'server' || !(S.apis && S.apis.instagram)) return;
  try {
    const j = await api('ig/enrich', { method: 'POST', body: { usernames: rs.map(r => r.u) } });
    for (const x of j.rows) { const r = rs.find(q => q.u.toLowerCase() === x.username.toLowerCase()); if (!r) continue;
      if (x.error) { r.err = String(x.error); continue; }
      Object.assign(r, { name: x.name, bio: x.bio, followers: x.followers, er: x.er, posts30: x.posts30, email: r.email || x.email, recent: x.recent, captions: x.captions, avatar: x.avatar, err: '', src: 'api', at: ymd(today()) }); }
  } catch (er) { rs.forEach(r => r.err = er.message); }
}
async function addInfluencers(txt, b, cat) {
  const rows = String(txt).split(/\n/).map(l => l.trim()).filter(Boolean), add = [];
  for (const l of rows) {
    const u = parseHandle(l.split(',')[0]); if (!u) continue; const email = (l.match(/[\w.+-]+@[\w-]+\.[\w.-]+/) || [''])[0];
    if ((S.influencers || []).some(r => r.b === b && r.u.toLowerCase() === u.toLowerCase()) || add.some(r => r.u.toLowerCase() === u.toLowerCase())) continue;
    add.push({ id: 'i' + Date.now().toString(36) + Math.floor(Math.random() * 999), b, u, name: '', cat, followers: 0, er: 0, posts30: 0, email, status: '후보', goal: sub('ig', '리뷰'), log: [], src: 'manual' });
  }
  if (!add.length) return toast('새로 등록할 계정이 없습니다 (중복이거나 핸들 형식 오류)');
  toast(add.length + '명 등록' + (MODE === 'server' && S.apis && S.apis.instagram ? ' · 분석 중…' : ''));
  await enrich(add); (S.influencers ||= []).push(...add); save(); render();
  const fail = add.filter(r => r.err).length; if (fail) toast(fail + '명은 자동 분석 불가(개인·비공개 계정 등) — 팔로워/참여율을 직접 입력하세요');
}
const render0 = () => { if (PAGE === 'img' || PAGE === 'vid') return; render(); };
document.addEventListener('click', e => { const t = e.target.closest('[data-act]'); if (!t || ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return; const f = ACT[t.dataset.act]; if (f) f(t); });
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'brandSel') { S.sel = t.value; save(); render(); }
  else if (t.dataset.sel) { SUB[t.dataset.sel] = t.value; render(); }
  else if (t.dataset.act && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) ACT[t.dataset.act]?.(t);
});
document.addEventListener('submit', e => {
  const f = e.target.dataset.form; if (!f) return; e.preventDefault();
  if (f === 'kwsearch') { const q = $('#kwq').value.trim(); SUB.kwq = q; if (q && !S.kwHist.includes(q)) { S.kwHist.unshift(q); S.kwHist = S.kwHist.slice(0, 20); save(); } render();
    if (q && MODE === 'server') api('keywords?q=' + encodeURIComponent(q)).then(j => { SUB.kwReal = j.rows; render(); }, () => { SUB.kwReal = null; }); }
  if (f === 'ikw') { SUB.ik = $('#ikw').value.trim(); render(); }
  if (f === 'igadd') addInfluencers($('#igtxt').value, $('#igb').value, $('#igc').value.trim());
  if (f === 'evadd') { S.events.push({ id: 'e' + Date.now(), d: $('#e_d').value, ch: $('#e_c').value, t: $('#e_t').value }); save(); render(); }
  if (f === 'ugcq') { SUB.ugct = $('#ugcq').value.trim(); render(); }
  if (f === 'bradd') { const n = $('#bn').value.trim(); S.brands.push({ id: 'b' + Date.now().toString(36), name: n, kw: [n] }); save(); render(); }
  if (f === 'kwadd') { S.brands.find(b => b.id === e.target.dataset.b).kw.push($('#nk').value.trim()); save(); render(); }
  if (f === 'cadd') { if (S.competitors.length >= 10) return toast('경쟁사는 최대 10개입니다'); S.competitors.push({ name: $('#cn').value.trim(), url: $('#cu').value.trim() }); save(); render(); }
});

// ---------- 로그인 ----------
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
let ADS_STATUS = {};
async function reloadAds() { try { const j = await api('ads'); loadAds(j.rows); ADS_STATUS = j.status || {}; } catch { } }
async function enter(u) {
  USER = u; ROLE = u.role; $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  if (MODE === 'server') {
    try {
      const st = await api('state'); S = { ...defaults(), ...st, sel: LOCAL_UI.sel, period: LOCAL_UI.period };
      SENT = Object.fromEntries(Object.keys(st).map(k => [k, JSON.stringify(st[k])]));
      S.apis = await api('integrations').catch(() => ({}));
      await reloadAds();
      window.__extraBrands = S.brands.filter(b => !DEFAULT_BRANDS.some(d => d.id === b.id)).map(b => b.id);
    } catch (e) { toast('서버 데이터를 불러오지 못했습니다: ' + e.message); }
  }
  const h = location.hash.slice(1); if (VIEWS[h]) PAGE = h; tickUploads(); render();
}
$('#loginForm').addEventListener('submit', async e => {
  e.preventDefault(); const id = $('#lid').value.trim(), pw = $('#lpw').value;
  if (MODE === 'server') { try { await enter(await api('login', { method: 'POST', body: { id, password: pw } })); } catch (er) { $('#lerr').textContent = er.message; } return; }
  const u = USERS[id];
  if (u && u.hash === await sha(`wps:${id}:${pw}`)) { sessionStorage.setItem('wps_u', id); enter({ id, ...u }); } else $('#lerr').textContent = 'ID 또는 비밀번호가 올바르지 않습니다.';
});
window.addEventListener('hashchange', () => { const h = location.hash.slice(1); if (USER && VIEWS[h] && h !== PAGE) { PAGE = h; render(); } });
(async () => { // 백엔드가 있으면 서버 모드, 없으면 정적 데모(로컬 모드)
  try { await api('health'); MODE = 'server'; } catch { MODE = 'local'; }
  if (MODE === 'server') { try { await enter(await api('me')); return; } catch { } }
  else { const su = sessionStorage.getItem('wps_u'); if (su && USERS[su]) return enter({ id: su, ...USERS[su] }); }
  $('#login').classList.remove('hidden');
})();
