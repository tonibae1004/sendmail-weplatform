// Meta(Facebook/Instagram) 광고 인사이트 — 광고(소재) 단위 일별
const env = n => process.env[n] || '';
exports.configured = () => !!env('META_ACCESS_TOKEN');
exports.fetchDaily = async (accountId, since, until) => {
  const id = String(accountId).startsWith('act_') ? accountId : 'act_' + accountId, v = env('META_API_VERSION') || 'v21.0';
  const q = new URLSearchParams({ level: 'ad', time_increment: '1', limit: '500', fields: 'ad_name,impressions,clicks,spend,actions,action_values', time_range: JSON.stringify({ since, until }) });
  let url = `https://graph.facebook.com/${v}/${id}/insights?${q}`; const rows = [];
  const sumType = (arr, types) => (arr || []).filter(a => types.includes(a.action_type)).reduce((s, a) => s + (+a.value || 0), 0);
  const PUR = ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'];
  for (let page = 0; url && page < 50; page++) {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + env('META_ACCESS_TOKEN') } }), j = await r.json();
    if (!r.ok) throw new Error('meta ' + r.status + ' ' + (j.error && j.error.message));
    for (const x of j.data || []) rows.push({ d: x.date_start, cr: x.ad_name || '(이름 없음)', imp: +x.impressions || 0, clk: +x.clicks || 0, spend: +x.spend || 0, conv: sumType(x.actions, PUR), rev: sumType(x.action_values, PUR) });
    url = j.paging && j.paging.next;
  }
  return rows;
};
