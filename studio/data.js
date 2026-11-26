// 목업 데이터 · 계산 로직. 실제 API 연동 시 이 파일의 함수들을 서버 호출로 교체한다.
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Math.round(n).toLocaleString('ko-KR');
const pct = (n, d = 1) => (n * 100).toFixed(d) + '%';
function rng(seed) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = (r, arr) => arr[Math.floor(r() * arr.length)];

const USERS = { // 평문 비밀번호는 저장하지 않고 sha256("wps:id:pw") 만 보관 (프로토타입용; 운영은 서버 인증 필수)
  weplatform01: { hash: 'a89fdc5c49fa2a2a21ffe2a8a68b1cb3226cc6dbb50912fa96bc283c665a8d63', role: 'staff', name: '위플랫폼 직원' },
  bobw01: { hash: '24db41a4038c6a63e90d5598c5872a4153c754dd2d340588180621dfcda5f8ed', role: 'client', name: 'B&W 고객사', brands: ['bw'] },
};
const DEFAULT_BRANDS = [
  { id: 'bo', name: 'Bang & Olufsen (B&O)', kw: ['뱅앤올룹슨', '베오플레이', '프리미엄 스피커'] },
  { id: 'bw', name: 'Bowers & Wilkins', kw: ['바워스앤윌킨스', '헤드폰 추천', '하이파이 스피커'] },
];
const CHANNELS = ['네이버', '구글', '메타', '카카오'];
const CONTENT_PLATFORMS = ['naver 블로그', 'instagram', 'facebook', 'kakao', 'tiktok', 'X', 'thread'];
const POS_KW = ['음질', '디자인', '고급스러움', '사운드', '만족', '선물', '배송 빠름', '설치 친절'];
const NEG_KW = ['가격', '지연', '불친절', '결함', '연결 끊김', 'A/S', '배송 늦음', '재고'];

// ---------- 광고 일별 데이터 (브랜드·매체별 365일) ----------
const _cache = {};
// 서버가 수집한 실데이터. rows: [{b,ch,d,cr,imp,clk,spend,conv,rev}]
let ADS = null;
function loadAds(rows) {
  ADS = { has: {}, d: {}, cr: {} }; for (const k in _cache) delete _cache[k];
  const cut = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  for (const r of rows) {
    ADS.has[r.b] = true;
    const o = ((ADS.d[r.b] ||= {})[r.ch] ||= {})[r.d] ||= { imp: 0, clk: 0, spend: 0, conv: 0, rev: 0 };
    for (const f of ['imp', 'clk', 'spend', 'conv', 'rev']) o[f] += r[f];
    if (r.d >= cut) { const c = ((ADS.cr[r.b] ||= {})[r.ch] ||= {})[r.cr] ||= { imp: 0, clk: 0, spend: 0, rev: 0 }; for (const f of ['imp', 'clk', 'spend', 'rev']) c[f] += r[f]; }
  }
}
const isReal = sel => !!ADS && brandIds(sel).some(b => ADS.has[b]);
function realDaily(brand, ch) {
  const out = [], m = (ADS.d[brand] || {})[ch] || {};
  for (let i = 364; i >= 0; i--) out.push(m[new Date(Date.now() - i * 864e5).toISOString().slice(0, 10)] || { imp: 0, clk: 0, spend: 0, conv: 0, rev: 0 });
  return out;
}
function daily(brand, ch) {
  const k = brand + ch;
  if (_cache[k]) return _cache[k];
  if (ADS && ADS.has[brand]) return (_cache[k] = realDaily(brand, ch));
  const r = rng('ads' + k), base = { 네이버: 1.0, 구글: 1.2, 메타: 0.9, 카카오: 0.5 }[ch] * (brand === 'bo' ? 1.3 : 1);
  const out = [];
  for (let d = 0; d < 365; d++) {
    const season = 1 + 0.25 * Math.sin((d / 365) * Math.PI * 4), wk = [1, 1, 1.05, 1, 1.1, .8, .7][d % 7];
    const imp = 42000 * base * season * wk * (0.8 + r() * 0.4);
    const clk = imp * (0.012 + r() * 0.012);
    const spend = clk * (380 + r() * 220);
    const conv = clk * (0.018 + r() * 0.02);
    const rev = conv * (45000 + r() * 40000);
    out.push({ imp, clk, spend, conv, rev });
  }
  return (_cache[k] = out);
}
const sum = (a, f) => a.reduce((s, x) => s + f(x), 0);
function bucketSize(p) { return { day: 1, week: 7, month: 30 }[p]; }
function bucketCount(p) { return { day: 30, week: 12, month: 12 }[p]; }
function agg(rows) {
  const m = { imp: sum(rows, x => x.imp), clk: sum(rows, x => x.clk), spend: sum(rows, x => x.spend), conv: sum(rows, x => x.conv), rev: sum(rows, x => x.rev) };
  return { ...m, ctr: m.imp ? m.clk / m.imp : 0, cvr: m.clk ? m.conv / m.clk : 0, cpa: m.conv ? m.spend / m.conv : 0, roas: m.spend ? m.rev / m.spend : 0 };
}
function brandIds(sel) { return sel === 'all' ? DEFAULT_BRANDS.map(b => b.id).concat(STATE_EXTRA_BRANDS()) : [sel]; }
function STATE_EXTRA_BRANDS() { return (window.__extraBrands || []); }
// i번째 최근 버킷(0=현재) 의 매체별 집계
function bucket(sel, ch, p, i) {
  const n = bucketSize(p), rows = [];
  for (const b of brandIds(sel)) {
    const d = daily(b, ch), end = d.length - i * n;
    rows.push(...d.slice(end - n, end));
  }
  return agg(rows);
}
function series(sel, p, key, ch) {
  const out = [];
  for (let i = bucketCount(p) - 1; i >= 0; i--) {
    const chs = ch ? [ch] : CHANNELS;
    const t = { imp: sum(chs, c => bucket(sel, c, p, i).imp), clk: sum(chs, c => bucket(sel, c, p, i).clk), spend: sum(chs, c => bucket(sel, c, p, i).spend), conv: sum(chs, c => bucket(sel, c, p, i).conv), rev: sum(chs, c => bucket(sel, c, p, i).rev) };
    out.push(key === 'roas' ? (t.spend ? t.rev / t.spend : 0) : t[key]);
  }
  return out;
}
const CREATIVE_NAMES = ['시즌 프로모션 A', '신제품 런칭 영상', '리뷰 카드뉴스', '체험존 방문 유도', '브랜드 스토리 15초', '비교 소구형 배너', '후기 인용 배너'];
function creatives(sel, ch) {
  if (isReal(sel)) {
    const m = {}; for (const b of brandIds(sel)) for (const [n, c] of Object.entries(((ADS.cr[b] || {})[ch]) || {})) { const o = m[n] ||= { imp: 0, clk: 0, spend: 0, rev: 0 }; for (const f in o) o[f] += c[f]; }
    return Object.entries(m).map(([name, c]) => ({ name, spend: c.spend, rev: c.rev, roas: c.spend ? c.rev / c.spend : 0, ctr: c.imp ? c.clk / c.imp : 0, clicks: c.clk })).filter(x => x.spend > 0).sort((a, b) => b.roas - a.roas).slice(0, 5);
  }
  const r = rng('cr' + sel + ch);
  return CREATIVE_NAMES.map(n => {
    const spend = 3e6 + r() * 9e6, roas = 1.5 + r() * 5, clicks = 2000 + r() * 9000;
    return { name: n, spend, roas, rev: spend * roas, ctr: 0.008 + r() * 0.02, clicks };
  }).sort((a, b) => b.roas - a.roas).slice(0, 5);
}
function contentItems(sel) {
  const r = rng('ct' + sel), out = [];
  for (const p of CONTENT_PLATFORMS) for (let i = 0; i < 3; i++) {
    out.push({ platform: p, title: pick(r, ['언박싱 후기', '매장 방문기', '사운드 비교', '시즌 이벤트 소개', '설치 현장', '고객 인터뷰']) + ' #' + (i + 1), likes: Math.floor(r() * 3000), comments: Math.floor(r() * 300), shares: Math.floor(r() * 150) });
  }
  return out.sort((a, b) => (b.likes + b.comments * 3 + b.shares * 5) - (a.likes + a.comments * 3 + a.shares * 5));
}
function sentimentSummary(sel) {
  const r = rng('sn' + sel);
  const pos = POS_KW.map(k => ({ k, n: Math.floor(40 + r() * 260) })).sort((a, b) => b.n - a.n);
  const neg = NEG_KW.map(k => ({ k, n: Math.floor(10 + r() * 120) })).sort((a, b) => b.n - a.n);
  const P = sum(pos, x => x.n), N = sum(neg, x => x.n), neu = Math.floor((P + N) * 0.25);
  return { pos, neg, P, N, neu, score: (P - N) / (P + N) };
}
const FIX = { '가격': '가격 부담 완화를 위한 분할 결제·체험 후 구매 안내 강화', '지연': '배송·설치 일정 사전 안내 및 지연 시 즉시 알림', '불친절': '응대 스크립트 개선, 지점 CS 교육', '결함': '초기 불량 교환 절차를 상세페이지에 명시', '연결 끊김': '블루투스·Wi-Fi 연결 가이드 콘텐츠 제작', 'A/S': 'A/S 센터 위치·소요 기간 투명 공개', '배송 늦음': '배송 현황 알림톡 도입', '재고': '재고 입고 알림 신청 기능 안내' };
const SEASONS = [[1, '신년·설 선물', '"설 선물 고민 끝" 프리미엄 오디오 선물 큐레이션'], [2, '졸업·입학', '새 출발 선물 카드뉴스 4컷'], [3, '봄 인테리어', '우리 집 거실 사운드 세팅 가이드 릴스'], [4, '봄맞이 체험', '체험존 방문 예약 O2O 쿠폰'], [5, '가정의 달', '부모님 선물 TOP3 리뷰 숏츠'], [6, '여름 시즌', '야외 블루투스 스피커 후기 UGC'], [7, '휴가철', '휴가 전 헤드폰 체크리스트'], [8, '여름 휴가', '출장·여행용 노이즈캔슬링 비교'], [9, '추석 선물', '추석 선물세트 소구형 광고'], [10, '가을 전시', '신제품 런칭 티저 15초'], [11, '블랙프라이데이 시즌', '연말 결산 · 시즌 기획전 (정책 검수 필수)'], [12, '연말 선물', '크리스마스 선물 가이드 + 매장 방문 쿠폰']];

// ---------- 검색량 ----------
function kwMetrics(kw) {
  const r = rng('kw' + kw), vol = Math.floor(800 + r() * 48000), now = new Date(2026, 10, 1);
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1), s = 1 + 0.3 * Math.sin((d.getMonth() / 12) * Math.PI * 2 + r());
    months.push({ ym: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'), v: Math.floor(vol * s * (0.9 + r() * 0.2)) });
  }
  const m = Math.floor(r() * 100) / 100, last3 = sum(months.slice(-3), x => x.v), prev3 = sum(months.slice(-6, -3), x => x.v);
  return {
    kw, avg: Math.round(sum(months, x => x.v) / 12), total: sum(months, x => x.v), delta: (last3 - prev3) / prev3,
    cpc: Math.floor(180 + r() * 1400), comp: Math.floor(r() * 100), type: pick(r, ['통합검색 · 쇼핑', '파워링크 · 쇼핑', '블로그 · 지식인', '쇼핑 · 이미지']),
    intent: pick(r, ['정보 탐색', '비교 · 구매 검토', '구매 의도', '브랜드 탐색']), gender: m > .5 ? '남성 우세' : '여성 우세', male: Math.round(30 + m * 40), female: 100 - Math.round(30 + m * 40),
    age: pick(r, ['30대', '40대', '20-30대', '30-40대', '40-50대']), months,
  };
}

// ---------- 정책/카피 검수 ----------
const POLICY = [
  [/최저가|최고|1위|유일|세계 최초|100%\s*(보장|만족)/, '최상급·절대 표현은 근거 없이 사용 불가 (표시광고법)'],
  [/무료|공짜|0원/, '무료 표현은 스팸/심사 반려 가능성 — 조건 명시 필요'],
  [/반값|1\+1|사은품|증정|무이자|블랙프라이데이/, '판촉성 표현 — 업무용 문구로 완화 권장'],
  [/완치|치료|의학적|부작용 없음/, '의료·건강 효능 표현 불가'],
  [/지금 안 사면|마감 임박|오늘만|선착순/, '긴급·희소성 압박 표현 — 플랫폼 정책 위반 소지'],
  [/(.)\1{4,}|[!]{3,}/, '과도한 반복·느낌표 — 스팸 판정 소지'],
];
function reviewCopy(text) {
  const issues = [];
  for (const [re, msg] of POLICY) { const m = text.match(re); if (m) issues.push({ word: m[0], msg }); }
  const lines = text.split(/\n/).filter(Boolean), long = lines.filter(l => l.length > 28);
  const quality = [];
  if (long.length) quality.push(`한 줄 28자 초과 ${long.length}건 — 자막은 짧게 끊기`);
  if (text.trim().length < 6) quality.push('카피가 너무 짧음');
  if (!/[가-힣]/.test(text)) quality.push('한글 카피 없음');
  return { issues, quality, ok: !issues.length && !quality.length };
}

// ---------- 인플루언서 ----------
const INFL = (() => {
  const r = rng('infl'), cats = ['오디오/가전', '인테리어', '테크/IT', '라이프스타일', '음악', '여행'], out = [];
  const names = ['사운드랩', '홈앤하이파이', '리빙노트', '테크포인트', '뮤직러버K', '데일리하우스', '오디오덕후', '감성인테리어', '트립앤사운드', '기어리뷰', '거실의정석', '플레이리스트J'];
  names.forEach((n, i) => out.push({ id: i, name: '@' + n, cat: cats[i % cats.length], followers: Math.floor(5000 + Math.pow(r(), 2) * 480000), er: 0.01 + r() * 0.07, male: Math.floor(30 + r() * 40), age: pick(r, ['20대', '30대', '40대']), fake: r() * 0.2, collab: pick(r, ['Sonos', 'Marshall', 'LG 시그니처', '삼성 비스포크', '무인양품', '이케아']) }));
  return out;
})();
const REVIEWS = (sel) => {
  const r = rng('rv' + sel), src = ['네이버 플레이스', '네이버 블로그', '네이버 카페', '인스타그램', '커뮤니티'];
  const pos = ['음질이 기대 이상이에요. 거실 분위기가 달라졌습니다', '디자인이 정말 고급스럽고 설치도 친절했어요', '선물로 드렸는데 너무 만족하십니다', '직원분이 끝까지 설명해주셔서 만족스러웠어요'];
  const neg = ['배송이 지연되어 일정이 꼬였습니다', '매장 응대가 불친절해서 실망했어요', '초기 결함으로 교환했는데 A/S가 오래 걸렸어요', '블루투스 연결 끊김이 잦습니다'];
  return Array.from({ length: 24 }, (_, i) => { const p = r() > .38; return { id: i, src: pick(r, src), branch: pick(r, ['강남', '압구정', '판교', '부산']), pos: p, text: pick(r, p ? pos : neg), likes: Math.floor(r() * 120), day: Math.floor(r() * 30) }; });
};
