// 엑셀/CSV 파싱 - 컬럼명을 유연하게 매핑
const XLSX = require('xlsx');

const COLUMN_ALIASES = {
  name: ['업체명', '회사명', '상호', '브랜드', '브랜드명', '업체', '회사', 'name', 'company', '광고주', '광고주명', '쇼핑몰명', '스토어명'],
  website: ['웹사이트', '사이트', '사이트주소', '홈페이지', 'url', 'website', '링크', '스토어링크', '쇼핑몰주소', '웹사이트 주소'],
  email: ['이메일', '메일', 'email', 'e-mail', '이메일주소', '메일주소'],
  phone: ['전화번호', '연락처', '전화', 'phone', 'tel', '휴대폰', '대표번호'],
  industry: ['업종', '대분류', '카테고리', '대카테고리', 'industry', 'category'],
  category_mid: ['중분류', '중카테고리', '중'],
  category_sub: ['소분류', '소카테고리', '소'],
  contact_name: ['담당자', '담당자명', '담당자 이름', '담당', '성함', 'contact', 'contact name'],
  note: ['특이사항', '비고', '메모', 'note', '설명'],
  platform: ['플랫폼', 'platform', '채널'],
  reason: ['사유', '이유', 'reason'],
};

function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, '');
}

function buildColumnMap(headerRow) {
  const map = {};
  headerRow.forEach((h, idx) => {
    const key = norm(h);
    if (!key) return;
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (map[field] !== undefined) continue;
      if (aliases.some(a => norm(a) === key)) { map[field] = idx; return; }
    }
  });
  // 부분 일치 보완
  headerRow.forEach((h, idx) => {
    const key = norm(h);
    if (!key) return;
    for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
      if (map[field] !== undefined) continue;
      if (aliases.some(a => key.includes(norm(a)))) { map[field] = idx; return; }
    }
  });
  return map;
}

// 머리글 행이 없는 시트: 열마다 값의 생김새로 무슨 열인지 정한다.
//  - 도메인/URL · 이메일 · 전화번호 열은 내용으로 판별 (도메인 열이 여럿이면 첫 열은 website, 나머지는 extraWebsites)
//  - 글자 열 중 값이 거의 안 겹치는 첫 열은 업체명, 같은 값이 여러 행에 반복되는 열(예: '판촉물', '통합플랫폼 (홈쇼핑)')은 분류라 note
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i;
const URL_RE = /^(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]\S*)?$/i;
const PHONE_RE = /^(?:\+?82[\s-]?)?0?\d{1,2}[\s-]?\d{3,4}[\s-]?\d{4}$/;
function guessColumns(rows) {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const cols = [];
  for (let c = 0; c < width; c++) {
    const vals = rows.map((r) => String(r[c] ?? '').trim()).filter(Boolean);
    if (!vals.length) { cols.push('empty'); continue; }
    const share = (re) => vals.filter((v) => re.test(v)).length / vals.length;
    if (share(EMAIL_RE) >= 0.6) cols.push('email');
    else if (share(URL_RE) >= 0.6) cols.push('url');
    else if (share(PHONE_RE) >= 0.6) cols.push('phone');
    else cols.push(vals.length >= 5 && new Set(vals).size <= vals.length / 2 ? 'category' : 'text');
  }
  const first = (t) => cols.indexOf(t);
  return {
    name: first('text'), email: first('email'), phone: first('phone'), note: first('category'),
    website: first('url'), extraWebsites: cols.map((t, i) => (t === 'url' ? i : -1)).filter((i) => i >= 0 && i !== first('url')),
  };
}

// buffer -> [{name, website, email, phone, industry, ...}]
function parseWorkbook(buffer, opts = {}) {
  const wb = XLSX.read(buffer, { type: 'buffer', raw: false });
  const out = [];
  const sheets = opts.allSheets ? wb.SheetNames : [wb.SheetNames[0]];
  for (const sn of sheets) {
    const ws = wb.Sheets[sn];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false });
    if (!rows.length) continue;
    // 헤더 행 찾기 (첫 5행 안에서 '업체명' 등 키워드가 있는 행)
    let headerIdx = 0;
    for (let i = 0; i < Math.min(5, rows.length); i++) {
      const map = buildColumnMap(rows[i]);
      if (map.name !== undefined || map.email !== undefined) { headerIdx = i; break; }
    }
    const map = buildColumnMap(rows[headerIdx]);
    const hasHeader = map.name !== undefined || map.email !== undefined || map.website !== undefined;
    // 머리글이 없으면 열 내용으로 판별한 위치를 쓴다 (못 찾은 항목은 -1 → 빈 값)
    const guess = hasHeader ? null : guessColumns(rows);
    for (let i = hasHeader ? headerIdx + 1 : 0; i < rows.length; i++) {
      const r = rows[i];
      const cell = (idx) => (idx === undefined || idx < 0 ? '' : String(r[idx] ?? '').trim());
      const pick = (f) => cell(guess ? guess[f] : map[f]);
      const rec = {
        name: pick('name'),
        website: pick('website'),
        email: pick('email'),
        phone: pick('phone'),
        contact_name: pick('contact_name'),
        industry: pick('industry'),
        category_mid: pick('category_mid'),
        category_sub: pick('category_sub'),
        note: pick('note'),
        platform: pick('platform'),
        reason: pick('reason'),
        sheet: sn,
      };
      const extra = guess ? guess.extraWebsites.map(cell).filter(Boolean) : [];
      if (extra.length) rec.extraWebsites = extra;
      if (!rec.name && !rec.email && !rec.website && !extra.length) continue;
      out.push(rec);
    }
  }
  return out;
}

function toWorkbookBuffer(rows, sheetName = 'Sheet1') {
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { parseWorkbook, toWorkbookBuffer };
