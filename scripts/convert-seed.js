// 구글시트에서 내려받은 원본 JSON({range, values})을 seed/blocked.json 형태로 변환
// 사용: node scripts/convert-seed.js <raw.json> <out.json>
const fs = require('fs');
const path = require('path');

const [,, rawPath, outPath] = process.argv;
if (!rawPath || !outPath) {
  console.error('usage: node scripts/convert-seed.js <raw.json> <out.json>');
  process.exit(1);
}
const longPath = (p) => (process.platform === 'win32' && !p.startsWith('\\\\?\\') ? '\\\\?\\' + path.resolve(p) : p);
const raw = JSON.parse(fs.readFileSync(longPath(rawPath), 'utf8'));
const rows = raw.values || [];

const URL_RE = /(?:https?:\/\/)?(?:www\.)?[a-z0-9\-]+(?:\.[a-z0-9\-]+)+(?:\/[^\s,]*)?/gi;
const EMAIL_RE = /[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}/gi;
const PHONE_RE = /(?:\+?\d{1,3}[\s\-]?)?(?:0\d{1,2}|1\d{3})[\s\-]?\d{3,4}[\s\-]?\d{4}/g;

const out = [];
const seen = new Set();
for (let i = 1; i < rows.length; i++) {
  const [name, info = '', date = ''] = rows[i];
  const n = (name || '').toString().trim();
  if (!n) continue;
  const emails = Array.from(new Set((info.match(EMAIL_RE) || []).map(s => s.toLowerCase())));
  const noEmail = info.replace(EMAIL_RE, ' ');
  const urls = Array.from(new Set((noEmail.match(URL_RE) || []).map(s => s.trim().replace(/[),.]+$/, ''))));
  const phones = Array.from(new Set((info.match(PHONE_RE) || []).map(s => s.trim())));
  const key = n.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key);
  out.push({ name: n, website: urls.join(' '), email: emails.join(' '), phone: phones.join(' '), registered_at: date });
}
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(out, null, 0), 'utf8');
console.log(`rows=${rows.length - 1} unique=${out.length} -> ${outPath}`);
