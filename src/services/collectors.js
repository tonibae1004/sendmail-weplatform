// 플랫폼/카테고리별 온라인 셀러 수집
//  - 네이버: 네이버 검색 API(쇼핑)로 판매처(mallName)와 링크 수집 (NAVER_CLIENT_ID/SECRET 필요)
//  - 기타 플랫폼: 플랫폼 검색 페이지를 조회해 판매자/브랜드명과 링크를 추출 (플랫폼 봇 차단 시 안내 메시지 반환)
const { db, normalizeDomain, getConfig, companyKeys, companyKeySet } = require('../db');
const { PLATFORMS, industryForWebsite } = require('../categories');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function dedupeByName(items) {
  const seen = new Set();
  return items.filter(it => {
    const k = (it.name || '').replace(/\s+/g, '').toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k); return true;
  });
}

async function naverShopping(keyword, limit = 100) {
  const id = getConfig('NAVER_CLIENT_ID'), secret = getConfig('NAVER_CLIENT_SECRET');
  if (!id || !secret) throw new Error('네이버 API 키가 설정되지 않았습니다. 관리 > API 관리에서 Client ID / Secret을 등록해 주세요.');
  const items = [];
  for (let start = 1; start <= Math.min(limit, 1000) && items.length < limit; start += 100) {
    const url = `https://openapi.naver.com/v1/search/shop.json?query=${encodeURIComponent(keyword)}&display=100&start=${start}&sort=sim`;
    const res = await fetch(url, { headers: { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': secret } });
    if (!res.ok) throw new Error(`네이버 API 오류 ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    for (const it of json.items || []) {
      const mall = (it.mallName || '').trim();
      if (!mall || mall === '네이버') continue;
      items.push({ name: mall, website: it.link, note: `상품: ${String(it.title).replace(/<[^>]+>/g, '')} / 브랜드: ${it.brand || ''} / 제조: ${it.maker || ''}`, category1: it.category1, category2: it.category2, category3: it.category3 });
    }
    if ((json.items || []).length < 100) break;
  }
  return dedupeByName(items);
}

// 일반 플랫폼: 검색 결과 HTML에서 판매자/브랜드와 링크를 추출 (베스트 에포트)
async function genericPlatform(platform, keyword) {
  const url = platform.searchUrl + encodeURIComponent(keyword);
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`${platform.name} 검색 페이지 응답 ${res.status} (봇 차단 가능성). 엑셀 업로드로 등록해 주세요.`);
  const html = await res.text();
  const items = [];
  const patterns = [
    /"(?:mallName|sellerName|brandName|brand_name|storeName|shopName|nickname)"\s*:\s*"([^"]{2,60})"/g,
    /"(?:mallUrl|sellerUrl|brandUrl|storeUrl|shopUrl)"\s*:\s*"([^"]{5,300})"/g,
  ];
  const names = Array.from(html.matchAll(patterns[0])).map(m => m[1]);
  const urls = Array.from(html.matchAll(patterns[1])).map(m => m[1].replace(/\\\//g, '/'));
  names.forEach((n, i) => items.push({ name: n, website: urls[i] || url, note: `${platform.name} 검색: ${keyword}` }));
  if (!items.length) {
    // 앵커 태그 기반 브랜드/스토어 링크 추출
    const re = /<a[^>]+href="([^"]+)"[^>]*>\s*([^<]{2,40})\s*<\/a>/g;
    for (const m of html.matchAll(re)) {
      const href = m[1], text = m[2].trim();
      if (/(brand|store|shop|seller|mall)/i.test(href) && !/^(더보기|전체|로그인|회원가입)/.test(text)) {
        items.push({ name: text, website: href.startsWith('http') ? href : new URL(href, url).href, note: `${platform.name} 검색: ${keyword}` });
      }
    }
  }
  if (!items.length) throw new Error(`${platform.name}은(는) 자동 수집이 차단되어 결과를 얻지 못했습니다. 해당 플랫폼 DB는 엑셀 업로드로 등록해 주세요.`);
  return dedupeByName(items);
}

async function collect(job) {
  const platform = PLATFORMS.find(p => p.key === job.platform);
  if (!platform) throw new Error('알 수 없는 플랫폼');
  const keyword = job.keyword || [job.category_sub, job.category_mid, job.industry].find(Boolean) || '';
  if (!keyword) throw new Error('검색 키워드(카테고리)를 선택해 주세요.');
  let items;
  if (platform.key === 'naver') items = await naverShopping(keyword, 300);
  else items = await genericPlatform(platform, keyword);
  return items;
}

async function runJob(jobId) {
  const job = db.prepare('SELECT * FROM collect_jobs WHERE id = ?').get(jobId);
  if (!job) return;
  db.prepare("UPDATE collect_jobs SET status = 'running' WHERE id = ?").run(jobId);
  try {
    const items = await collect(job);
    const known = companyKeySet();                 // 업체명·웹사이트 주소·이메일이 이미 있으면 건너뛴다
    const insert = db.prepare(`INSERT INTO companies(name, website, domain, industry, category_mid, category_sub, note, platform, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'collect')`);
    let added = 0;
    for (const it of items) {
      const domain = normalizeDomain(it.website);
      const keys = companyKeys({ name: it.name, website: it.website });
      if (keys.some((k) => known.has(k))) continue;
      for (const k of keys) known.add(k);
      insert.run(it.name, it.website || '', domain, industryForWebsite(it.website, job.industry), job.category_mid, job.category_sub, it.note || '', job.platform);
      added++;
    }
    db.prepare("UPDATE collect_jobs SET status = 'done', found = ?, added = ?, message = ?, finished_at = datetime('now','localtime') WHERE id = ?")
      .run(items.length, added, `${items.length}건 수집, ${added}건 신규 등록`, jobId);
  } catch (e) {
    db.prepare("UPDATE collect_jobs SET status = 'error', message = ?, finished_at = datetime('now','localtime') WHERE id = ?").run(String(e.message || e), jobId);
  }
}

module.exports = { runJob, naverShopping };
