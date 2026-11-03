// 구글 시트 CSV export 동기화 (시트가 '링크가 있는 모든 사용자'에게 공개되어 있어야 함)

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false;
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c === '\r') { /* skip */ }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

async function fetchSheetCsv(url) {
  if (!url) throw new Error('시트 URL이 설정되지 않았습니다.');
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 weplatform-sync' } });
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) throw new Error(`시트 요청 실패 (${res.status}). 시트 공유 설정을 '링크가 있는 모든 사용자'로 변경해 주세요.`);
  if (ct.includes('text/html')) throw new Error('시트가 비공개 상태입니다. 공유 설정을 "링크가 있는 모든 사용자(뷰어)"로 변경해 주세요.');
  const text = await res.text();
  return parseCsv(text);
}

module.exports = { fetchSheetCsv, parseCsv };
