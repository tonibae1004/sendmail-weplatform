// Google Ads API (REST, GAQL searchStream) — 광고 단위 일별
// ※ API 버전은 주기적으로 폐기되므로 GOOGLE_ADS_API_VERSION 으로 조정하세요.
const env = n => process.env[n] || '';
exports.configured = () => !!(env('GOOGLE_ADS_DEVELOPER_TOKEN') && env('GOOGLE_ADS_CLIENT_ID') && env('GOOGLE_ADS_CLIENT_SECRET') && env('GOOGLE_ADS_REFRESH_TOKEN'));
let tok = { v: '', exp: 0 };
async function token() {
  if (Date.now() < tok.exp) return tok.v;
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env('GOOGLE_ADS_CLIENT_ID'), client_secret: env('GOOGLE_ADS_CLIENT_SECRET'), refresh_token: env('GOOGLE_ADS_REFRESH_TOKEN'), grant_type: 'refresh_token' }) });
  const j = await r.json(); if (!r.ok) throw new Error('google oauth ' + (j.error || r.status));
  tok = { v: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 }; return tok.v;
}
exports.fetchDaily = async (customerId, since, until) => {
  const cid = String(customerId).replace(/-/g, ''), v = env('GOOGLE_ADS_API_VERSION') || 'v20';
  const query = `SELECT segments.date, ad_group_ad.ad.id, ad_group_ad.ad.name, campaign.name, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM ad_group_ad WHERE segments.date BETWEEN '${since}' AND '${until}'`;
  const headers = { Authorization: 'Bearer ' + await token(), 'developer-token': env('GOOGLE_ADS_DEVELOPER_TOKEN'), 'Content-Type': 'application/json' };
  if (env('GOOGLE_ADS_LOGIN_CUSTOMER_ID')) headers['login-customer-id'] = env('GOOGLE_ADS_LOGIN_CUSTOMER_ID').replace(/-/g, '');
  const out = []; let pageToken;
  for (let page = 0; page < 100; page++) {
    const r = await fetch(`https://googleads.googleapis.com/${v}/customers/${cid}/googleAds:search`, { method: 'POST', headers, body: JSON.stringify({ query, pageSize: 10000, pageToken }) });
    const j = await r.json(); if (!r.ok) throw new Error('google ' + r.status + ' ' + (j.error && j.error.message || ''));
    for (const x of j.results || []) out.push({ d: x.segments.date, cr: x.adGroupAd.ad.name || x.campaign.name || ('ad ' + x.adGroupAd.ad.id), imp: +x.metrics.impressions || 0, clk: +x.metrics.clicks || 0, spend: (+x.metrics.costMicros || 0) / 1e6, conv: +x.metrics.conversions || 0, rev: +x.metrics.conversionsValue || 0 });
    pageToken = j.nextPageToken; if (!pageToken) break;
  }
  return out;
};
