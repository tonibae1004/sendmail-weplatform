# 위플랫폼 메일 자동화 (사내용) — sendmail.weplatform.kr

기존 영업 자동화 사이트를 복제해 **발송 경로를 Brevo + Resend API로 바꾼** 사이트입니다.
화면(대시보드 · DB수집 · 메일 발송 · 수신함 · 관리)과 업체 DB · 영업정지 · 기광고주 · 레퍼런스 기능은 그대로이고, 메일이 나가는 길과 자료 전달 방식만 달라졌습니다.

## 무엇이 달라졌나

| 항목 | 기존 (weplatform-sendmail) | 이 사이트 (sendmail-weplatform) |
| --- | --- | --- |
| 발송 | Gmail SMTP → Cloudflare 중계 서버 | **Brevo API(하루 300) → Resend API(하루 100)** 직접 HTTPS 호출 |
| 한도 초과분 | 실패/대기 | **다음 날 09:00 자동 예약 발송** (발송내역에 "예약" 표시, 즉시 발송 버튼 있음) |
| 회사소개서 | 첨부파일 | **다운로드 링크** (`/d/…`) — 메일이 가볍고, 열람 여부가 발송내역에 기록됨 |
| 수신거부 | 없음 | 메일 하단 **수신거부 링크** (`/u/…`) — 누르면 영업정지 리스트에 자동 등록 |
| 반송 · 스팸 신고 | 받은편지함 반송 메일만 | **Brevo · Resend 웹훅**으로 즉시 반영 + 영업정지 자동 등록 |
| 회신 읽기 | 발송 계정 받은편지함 | **Gmail IMAP** (contact@weplatform.kr → weplatform0@gmail.com 전달) — 발송 계정과 분리 |
| 본문 양식 | 7개 | **19개 업종 전부** (5개 확정 + 12개 초안, 첨부 문구 → 링크 문구) |
| 광고 표기 | 없음 | 제목 "(광고)" 체크박스, 하단 발신자 정보 자동 |

## 처음 켜기 (운영 체크리스트)

1. **Brevo** 가입 → Senders & Domains 에서 `weplatform.kr` 도메인 추가 → 안내하는 DKIM · SPF(· DMARC) 레코드를 **카페24 DNS**에 추가 → 발신자 `contact@weplatform.kr` 인증 → SMTP & API › API Keys 에서 키 발급.
2. **Resend** 가입 → Domains 에 `weplatform.kr` 추가 → 안내하는 DNS 레코드를 카페24에 추가(Brevo와 별도 레코드) → API Keys 발급.
3. **Gmail** `weplatform0@gmail.com`: 2단계 인증 → 앱 비밀번호 발급. **하이웍스** contact@weplatform.kr 받은 메일을 이 Gmail로 자동 전달 설정.
4. GitHub에 이 폴더를 올리고 Render › New › **Blueprint** 로 `render.yaml` 배포. `sync: false` 항목(ADMIN_PASSWORD · BREVO_API_KEY · RESEND_API_KEY · GMAIL_APP_PASSWORD · DATA_STORE_SECRET · NAVER_CLIENT_SECRET)은 Render 대시보드 Environment 에 직접 입력.
5. Render › Settings › **Custom Domains** 에 `sendmail.weplatform.kr` 추가 → 카페24 DNS 에 `CNAME sendmail → sendmail-weplatform.onrender.com`.
6. 사이트 로그인 → **관리 › API 관리**: Brevo · Resend 연결 테스트(도메인 · 발신자 인증 상태 표시), Gmail 수신 테스트, **웹훅 주소**를 Brevo(Transactional › Webhooks) · Resend(Webhooks)에 등록.
7. 기존 사이트 **관리 › 백업 JSON 다운로드** → 이 사이트 **관리 › 복원**으로 업체 DB · 영업정지 · 기광고주 · 발송내역 · 양식 이전. 레퍼런스 파일은 다시 업로드.
8. **메일 발송 › 레퍼런스**: 업종 선택 → 양식 확인(초안 12개는 컨펌 후 "이 양식으로 저장") → 테스트 발송 → 대량 발송.

> 비밀번호 · API 키는 Render 환경변수 또는 API 관리 화면에만 입력하고 코드 · 문서 · 채팅에 적지 않습니다.

## 발송 흐름

- 대량 발송 시 수신자별로 본문을 치환해 Brevo `smtp/email`(messageVersions, 100통 단위)로 보내고, 오늘 Brevo 한도를 다 쓰면 Resend `emails/batch`(100통 단위)로 넘어갑니다.
- 둘 다 소진되면 남은 건은 `scheduled` 상태로 저장되고 다음 날 `MAIL_SCHEDULE_HOUR`(기본 9시)에 자동 발송됩니다. 발송내역 상세의 **예약 건 지금 발송**으로 앞당길 수 있습니다.
- 오늘 사용량은 발송 성공 건수(sends.accepted, 한국 시간 기준)로 계산하므로 별도 카운터 없이 서버가 재시작돼도 유지됩니다.
- `MAIL_DRY_RUN=true` 면 실제로 보내지 않고 성공 처리합니다(화면 · 흐름 점검용). 상태 알약과 대시보드에 "모의"로 표시됩니다.
- 비상시 `MAIL_PROVIDER=gmail` 로 바꾸면 기존 Gmail SMTP(+중계 서버) 경로로 발송됩니다.

## 메일 본문 · 링크

- 치환 변수: `{담당자명}` `{브랜드명}` `{업종}` `{발송자}` `{자료링크}` `{수신거부링크}` (두 겹 중괄호도 인식).
- 자료를 고르면 `{자료링크}` 자리에 `PUBLIC_URL/d/<토큰>` 링크가 들어가고, 양식에 그 자리가 없으면 본문 끝에 "▶ 회사소개서 보기" 줄이 붙습니다. 자료를 고르지 않으면 링크 안내 줄이 자동으로 빠집니다.
- 모든 메일 하단에 `MAIL_FOOTER`(상호 · 연락처 · 주소)와 수신거부 링크가 붙습니다. "(광고)" 표기는 발송 화면의 체크박스로 켭니다.
- 토큰은 `SESSION_SECRET`으로 서명하므로 이 값을 바꾸면 이미 보낸 링크는 열리지 않습니다.

## 회신 → 구글 시트 자동 정리

발송한 메일에 회신이 오면 본문에서 **기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용**을 뽑아 [인입광고주 리스트 시트](https://docs.google.com/spreadsheets/d/1JNVXrgs1R47ToWo0czofYJh2XONHjfyeH0e4mx8PVUo)에 한 줄씩 자동 추가합니다.

- 흐름: Gmail 받은편지함 확인(5분 간격) → 회신 감지(`src/services/inbox.js`) → 항목 추출 + 대기열(`sheet_queue`) → 시트에 붙인 Apps Script 웹앱으로 POST(`src/services/reply-sheet.js`) → 헤더 아래 첫 빈 행에 기록(`scripts/reply-sheet.gs`).
- 추출 규칙: 본문에 `성함: ○○○` `연락처: 010-…` `홈페이지: …` `월 예산: …` 같은 라벨이 있으면 그대로, 없으면 발송 당시 업체명 · 보낸 사람 이름 · 본문 속 휴대폰/전화번호 · 링크 · "예산 … 만원" 문장을 찾아 채웁니다. 못 찾은 칸은 비워 두고, 연락처가 없으면 회신 이메일 주소를 넣습니다. 문의내용은 인용(원문) 앞부분만 최대 2,000자.
- 수신거부 회신은 시트에 올리지 않고 영업정지 리스트로 갑니다. 같은 메일은 한 번만 올라가며, 전송 실패는 대기열에 남아 다음 수신 확인 때 자동 재시도합니다(관리 화면에서 "대기 건 지금 보내기" · "실패 건 다시 시도").
- `REPLY_SHEET_KINDS=reply,inquiry` 로 바꾸면 contact@ 로 직접 온 문의 메일도 시트에 올립니다.

**설정 (한 번만)**

1. 스프레드시트 열기 → **확장 프로그램 › Apps Script** → `scripts/reply-sheet.gs` 내용을 붙여 넣고 맨 위 `TOKEN`을 긴 임의 문자열로 바꿔 저장.
2. **배포 › 새 배포 › 웹 앱** — 실행 주체 "나", 액세스 권한 **"모든 사용자"** → 배포 → 권한 승인 → **웹 앱 URL**(`…/exec`) 복사.
3. 사이트 **관리 › API 관리 › 회신 → 구글 시트 자동 정리**에 웹 앱 URL과 토큰 입력 → 저장 → **웹앱 연결 테스트** (시트 이름 · 헤더 · 현재 행 수가 보이면 정상). Render 환경변수 `REPLY_SHEET_WEBAPP_URL` / `REPLY_SHEET_TOKEN`으로도 넣을 수 있습니다.
4. 시트는 3행 헤더(`기업명 · 성함 · 연락처 · 홈페이지 · 월 예산 · 문의내용 · 컨택 부서`) 구조를 그대로 쓰며, 헤더 글자가 있는 행을 자동으로 찾으므로 위쪽 안내 문구나 열 순서가 바뀌어도 동작합니다. "컨택 부서"는 비워 두므로 담당자가 채웁니다.

## 웹훅

- `POST /api/webhooks/brevo?token=…`, `POST /api/webhooks/resend?token=…` (토큰 없으면 401). 주소는 **관리 › API 관리 › 4. 웹훅**에 표시되며 "토큰 새로 만들기"로 재발급할 수 있습니다.
- delivered → 발송 건 `전달` 표시 / hard bounce · blocked · invalid · spam · complaint · unsubscribed → 실패 또는 수신거부 표시 + **영업정지 리스트 자동 등록**.

## 로컬 실행

```bash
npm install
cp .env.example .env     # 값 채우기 (API 키 없이 MAIL_DRY_RUN=true 로 화면만 점검 가능)
npm start                # http://localhost:3000
```

`.claude/launch.json` 의 `sendmail-demo` 는 임시 DATA_DIR + 모의 발송으로 3200 포트에서 띄웁니다.

## 환경변수

| 키 | 설명 |
| --- | --- |
| `MAIL_PROVIDER` | `api`(Brevo+Resend, 기본) · `gmail`(비상용) · `hiworks`(보류) |
| `BREVO_API_KEY` / `BREVO_DAILY_LIMIT` | Brevo 키 · 하루 한도(무료 300) |
| `RESEND_API_KEY` / `RESEND_DAILY_LIMIT` | Resend 키 · 하루 한도(무료 100) |
| `MAIL_SCHEDULE_HOUR` | 한도 초과분을 보내는 다음 날 시각 (기본 9) |
| `MAIL_DRY_RUN` | `true` 면 모의 발송 |
| `MAIL_FROM` / `MAIL_FROM_NAME` / `MAIL_REPLY_TO` / `MAIL_FOOTER` | 보낸 사람 · 표시 이름 · 회신 주소 · 하단 발신자 정보 |
| `PUBLIC_URL` | 자료 링크 · 수신거부 링크 주소 (`https://sendmail.weplatform.kr`) |
| `INBOX_PROVIDER` / `GMAIL_USER` / `GMAIL_APP_PASSWORD` / `INBOX_POLL_MINUTES` / `INBOX_STORE_ALL` | 수신(IMAP) 설정 |
| `WEBHOOK_TOKEN` | 웹훅 주소의 `?token=` 값 |
| `SMTP_*` / `POP3_*` / `MAIL_RELAY_*` / `MAIL_CONCURRENCY` / `MAIL_SEND_INTERVAL_MS` | 하이웍스 · SMTP 중계 (비상용) |
| `DATA_STORE_KEY` / `DATA_STORE_URL` / `DATA_STORE_SECRET` | Cloudflare D1 데이터 보관 (`weplatform-sendmail`) |
| `NAVER_CLIENT_ID` / `NAVER_CLIENT_SECRET` / `BLOCKED_SHEET_CSV` / `ADVERTISER_SHEET_CSV` | DB 수집 · 시트 동기화 |
| `REPLY_SHEET_WEBAPP_URL` / `REPLY_SHEET_TOKEN` / `REPLY_SHEET_KINDS` / `REPLY_SHEET_URL` | 회신 → 인입광고주 시트 자동 정리 (Apps Script 웹앱) |
| `ADMIN_ID` / `ADMIN_PASSWORD` / `SESSION_SECRET` / `DATA_DIR` / `TZ` | 로그인 · 세션 · 데이터 폴더 · 시간대 |

모든 메일 · API 관련 값은 **관리 › API 관리** 화면에서도 저장할 수 있으며 환경변수보다 우선합니다.

## 데이터 보관 (Cloudflare D1)

`relay/` 폴더의 Worker가 D1 보관소 역할을 합니다. `DATA_STORE_KEY=weplatform-sendmail` 로 기존 사이트(`weplatform-prod`)와 분리해 보관하며, 변경 뒤 수십 초 안에 DB 스냅샷 · 업로드 파일이 저장되고 서버가 켜질 때 되살아납니다. 같은 Worker가 비상용 SMTP 중계도 맡습니다.

## 데이터 수집 관련 안내

네이버 쇼핑 · 웹문서 검색 API로 판매처(브랜드) 후보를 모으고, 영업정지 · 기광고주 시트와 대조해 제외합니다. 수집한 이메일로 발송할 때는 수신거부 링크와 발신자 정보를 반드시 포함해야 하며, 사이트가 자동으로 붙입니다.
