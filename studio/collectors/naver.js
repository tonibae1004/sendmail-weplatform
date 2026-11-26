// 네이버 검색광고 API — 캠페인 단위 일별 (소재 단위 상세는 추후 /ncc/ads 로 확장)
// ※ /stats 일별 응답 형식은 계정에서 실제 호출해 확인이 필요합니다 (아래는 문서 기준 방어적 구현).
const crypto = require('crypto');
const env = n => process.env[n] || '';
exports.configured = () => !!(env('NAVER_SEARCHAD_KEY') && env('NAVER_SEARCHAD_SECRET'));
async function call(customer, method, p, query = '') {
  const ts = String(Date.now()), sig = crypto.createHmac('sha256', env('NAVER_SEARCHAD_SECRET')).update(`${ts}.${method}.${p}`).digest('base64');
  const r = await fetch('https://api.searchad.naver.com' + p + query, { method, headers: { 'X-Timestamp': ts, 'X-API-KEY': env('NAVER_SEARCHAD_KEY'), 'X-Customer': String(customer), 'X-Signature': sig } });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('naver ' + r.status + ' ' + (j.title || j.message || '')); return j;
}
exports.fetchDaily = async (customer, since, until) => {
  const camps = await call(customer, 'GET', '/ncc/campaigns'), rows = [];
  const fields = encodeURIComponent(JSON.stringify(['impCnt', 'clkCnt', 'salesAmt', 'ccnt', 'convAmt'])), tr = encodeURIComponent(JSON.stringify({ since, until }));
  for (let i = 0; i < camps.length; i += 20) { // 한 번에 최대 20개 id
    const chunk = camps.slice(i, i + 20), names = Object.fromEntries(chunk.map(c => [c.nccCampaignId, c.name]));
    const j = await call(customer, 'GET', '/stats', `?ids=${chunk.map(c => c.nccCampaignId).join(',')}&fields=${fields}&timeRange=${tr}&timeIncrement=1`);
    for (const x of j.data || []) { const d = String(x.dateStart || x.statDt || '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3').slice(0, 10); if (!d) continue; rows.push({ d, cr: names[x.id] || x.id, imp: +x.impCnt || 0, clk: +x.clkCnt || 0, spend: +x.salesAmt || 0, conv: +x.ccnt || 0, rev: +x.convAmt || 0 }); }
  }
  return rows;
};
