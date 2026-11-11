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
    for (let i = hasHeader ? headerIdx + 1 : 0; i < rows.length; i++) {
      const r = rows[i];
      const pick = (f, fallbackIdx) => {
        const idx = map[f] !== undefined ? map[f] : fallbackIdx;
        return idx === undefined ? '' : String(r[idx] ?? '').trim();
      };
      const rec = {
        name: pick('name', hasHeader ? undefined : 0),
        website: pick('website', hasHeader ? undefined : 1),
        email: pick('email', hasHeader ? undefined : 2),
        phone: pick('phone', hasHeader ? undefined : 3),
        contact_name: pick('contact_name'),
        industry: pick('industry'),
        category_mid: pick('category_mid'),
        category_sub: pick('category_sub'),
        note: pick('note'),
        platform: pick('platform'),
        reason: pick('reason'),
        sheet: sn,
      };
      if (!rec.name && !rec.email && !rec.website) continue;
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
