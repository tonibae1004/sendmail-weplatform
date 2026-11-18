/**
 * 회신 → 구글 시트 자동 정리 (Apps Script 웹앱)
 *
 * 스프레드시트 "인입광고주 리스트"에 붙여서 쓰는 코드입니다.
 * sendmail.weplatform.kr 서버가 회신 메일에서 뽑은 항목을 이 웹앱으로 POST 하면 헤더 아래에 한 줄씩 추가합니다.
 *
 * 설치 (한 번만)
 *  1. 스프레드시트 열기 → 메뉴 "확장 프로그램 › Apps Script"
 *  2. 열린 편집기의 Code.gs 내용을 모두 지우고 이 파일 내용을 붙여 넣기
 *  3. 아래 TOKEN 값을 아무 긴 문자열(영문·숫자 20자 이상)로 바꾸고 저장 (Ctrl+S)
 *  4. 오른쪽 위 "배포 › 새 배포" → 유형 "웹 앱" → 실행 주체 "나" · 액세스 권한 "모든 사용자" → 배포
 *     (처음 한 번 Google 계정 권한 승인 창이 뜹니다: 고급 › 안전하지 않은 페이지로 이동 › 허용)
 *  5. 생성된 "웹 앱 URL"(https://script.google.com/macros/s/…/exec)과 TOKEN 을
 *     sendmail.weplatform.kr › 관리 › API 관리 › "회신 → 구글 시트 자동 정리" 칸에 넣고 저장 → "웹앱 연결 테스트"
 *
 *  코드를 고친 뒤에는 "배포 › 배포 관리 › (연필) › 버전: 새 버전 › 배포" 를 해야 반영됩니다 (URL은 그대로).
 */

var TOKEN = 'CHANGE-ME-TO-A-LONG-RANDOM-STRING';   // ← 서버의 REPLY_SHEET_TOKEN 과 같은 값
var SHEET_NAME = '';                                  // 비우면 첫 번째 시트 (예: '인입광고주 리스트')
var HEADER_LABEL = '기업명';                           // 이 글자가 있는 행을 헤더로 본다
var COLUMNS = ['기업명', '성함', '연락처', '홈페이지', '월 예산', '문의내용'];   // 시트 헤더 글자 ↔ 서버가 보내는 항목
var VERSION = '2026-11-18';

function doGet() {
  return json_({ ok: true, version: VERSION, message: '회신 → 시트 웹앱이 동작 중입니다. 서버에서 POST 로 호출합니다.' });
}

function doPost(e) {
  var body;
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (err) { return json_({ ok: false, error: '요청 본문이 JSON 이 아닙니다.' }); }

  if (!TOKEN || TOKEN.indexOf('CHANGE-ME') === 0) return json_({ ok: false, error: 'Apps Script 의 TOKEN 을 먼저 바꿔 주세요.' });
  if (String(body.token || '') !== TOKEN) return json_({ ok: false, error: '토큰이 일치하지 않습니다.' });

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sheet = getSheet_();
    var head = findHeader_(sheet);
    if (body.ping) {
      return json_({ ok: true, version: VERSION, sheet: sheet.getName(), header: head.labels, rows: countRows_(sheet, head) });
    }
    var rows = Array.isArray(body.rows) ? body.rows : (body.row ? [body.row] : []);
    if (!rows.length) return json_({ ok: false, error: '추가할 행(rows)이 없습니다.' });

    var values = rows.map(function (r) {
      var line = [];
      for (var i = 0; i < head.labels.length; i++) line.push('');
      for (var j = 0; j < COLUMNS.length; j++) {
        var idx = head.index[normalize_(COLUMNS[j])];
        if (idx === undefined) continue;
        line[idx] = pick_(r, COLUMNS[j]);
      }
      return line;
    });

    var start = nextEmptyRow_(sheet, head);
    sheet.getRange(start, head.firstCol, values.length, head.labels.length).setValues(values);
    // 문의내용 칸은 줄바꿈이 있으니 위쪽 정렬 · 줄바꿈 표시
    sheet.getRange(start, head.firstCol, values.length, head.labels.length).setVerticalAlignment('top');
    var msgIdx = head.index[normalize_('문의내용')];
    if (msgIdx !== undefined) sheet.getRange(start, head.firstCol + msgIdx, values.length, 1).setWrap(true);

    return json_({ ok: true, appended: values.length, startRow: start, sheet: sheet.getName() });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------- 도우미 ----------
function getSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = SHEET_NAME ? ss.getSheetByName(SHEET_NAME) : ss.getSheets()[0];
  if (!sheet) throw new Error('시트 "' + SHEET_NAME + '" 를 찾을 수 없습니다.');
  return sheet;
}

// 상단 20행 안에서 "기업명" 이 있는 행을 헤더로 찾는다 → { row, firstCol, labels[], index{라벨:오프셋} }
function findHeader_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 8);
  var data = sheet.getRange(1, 1, Math.min(20, Math.max(sheet.getLastRow(), 1)), lastCol).getValues();
  for (var r = 0; r < data.length; r++) {
    for (var c = 0; c < data[r].length; c++) {
      if (normalize_(data[r][c]) === normalize_(HEADER_LABEL)) {
        var labels = [], index = {};
        for (var k = c; k < data[r].length; k++) {
          var v = String(data[r][k] || '').trim();
          if (!v && k > c) break;                 // 헤더가 끝나는 빈 칸까지
          labels.push(v); index[normalize_(v)] = k - c;
        }
        return { row: r + 1, firstCol: c + 1, labels: labels, index: index };
      }
    }
  }
  throw new Error('헤더 행("' + HEADER_LABEL + '" 이 있는 행)을 찾지 못했습니다. 시트 상단에 기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용 헤더가 있어야 합니다.');
}

// 헤더 아래에서 모든 칸이 비어 있는 첫 행 (가운데 빈 줄이 있으면 그 자리부터 채운다)
function nextEmptyRow_(sheet, head) {
  var last = sheet.getLastRow();
  if (last <= head.row) return head.row + 1;
  var vals = sheet.getRange(head.row + 1, head.firstCol, last - head.row, head.labels.length).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (vals[i].join('').trim() !== '') return head.row + 1 + i + 1;
  }
  return head.row + 1;
}

function countRows_(sheet, head) {
  var last = sheet.getLastRow();
  if (last <= head.row) return 0;
  var vals = sheet.getRange(head.row + 1, head.firstCol, last - head.row, head.labels.length).getValues();
  var n = 0;
  for (var i = 0; i < vals.length; i++) if (vals[i].join('').trim() !== '') n++;
  return n;
}

// 서버가 보내는 항목 이름(월예산 · 월 예산 둘 다) 에서 값 꺼내기
function pick_(row, label) {
  var want = normalize_(label);
  for (var k in row) if (normalize_(k) === want) return toCell_(row[k]);
  return '';
}
function toCell_(v) {
  if (v === null || v === undefined) return '';
  var s = String(v);
  if (/^[=+\-@]/.test(s)) s = "'" + s;           // 수식으로 해석되지 않게
  return s.length > 45000 ? s.slice(0, 45000) : s;
}
function normalize_(s) { return String(s || '').replace(/\s+/g, '').toLowerCase(); }
function json_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
