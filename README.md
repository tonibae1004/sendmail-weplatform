# 위플랫폼 영업 자동화 (사내용)

광고주 DB 수집 → 업종별 레퍼런스/뉴스레터 메일 대량 발송 → 성과 관리까지 한 곳에서 처리하는 사내 웹사이트입니다.

## 기능

| 메뉴 | 기능 |
| --- | --- |
| 대시보드 | 영업 세일즈 현황: 01 신규컨택 · 02 업종현황 · 03 발송 · 04 회신 광고주 · 05 거절 · 06 미응답 · 07 뉴스레터 수신동의, 회신 광고주 관리(무료진단 · 다음 액션 · 담당 · 단계), 이번 주 발송 업종, **주간 업종별 세일즈 현황**(주차·업종 일정 편집), 진단컨택→제안컨택 전환, 오늘 할 일 |
| DB수집 | **DB 현황**(업종 × 매체 DB량, 발송 가능 건수, 주차 일정 대비 정리가 필요한 리스트), 플랫폼(네이버·쿠팡·G마켓·11번가·옥션·올리브영·에이블리·무신사·알리·테무·컬리·29CM) × 카테고리(대·중·소) 수집, 엑셀 업로드로 업종별 DB 추가(담당자 컬럼 인식), 업체 DB 조회/수정/내보내기 |
| 1차 컨택 | 가망 광고주에게 보낼 회사소개서 · 레퍼런스(PPT/PDF)와 뉴스레터 파일을 업종별로 등록 · 관리 |
| 메일 발송 | 1차 컨택(레퍼런스) 발송 — **업종별 본문 양식 선택**(패션 · 뷰티 · 교육 · 식품 · 가전·리빙, `{담당자명}` `{브랜드명}` 치환, 양식 수정 저장), 뉴스레터 발송(기광고주 + 수신 동의 업체), 테스트 발송, 발송내역 · 건별 회신 상태 · 뉴스레터 수신동의 관리, 수신함(회신·반송 자동 반영) |
| 관리 | 영업정지 리스트(자동 제외), 기광고주, 업종별 고객 엑셀 대량 등록, 업종별 레퍼런스 등록, 고객 문의/진단 신청 실시간 관리, API 관리(발신·수신 계정 선택: **Gmail 사용 / 하이웍스 보류**, 중계 서버, 네이버 API, 구글시트 설정과 연결 테스트), 백업/복원 |

### 메일 계정 (Gmail 사용 · 하이웍스 보류)

- `MAIL_PROVIDER=gmail`이면 `GMAIL_USER` / `GMAIL_APP_PASSWORD`(16자리 앱 비밀번호)로 발송(smtp.gmail.com:465)하고, 수신은 IMAP(imap.gmail.com:993)으로 직접 읽습니다. 하이웍스 값(`SMTP_*`, `POP3_*`)은 그대로 보관하며 `MAIL_PROVIDER=hiworks`로 바꾸면 다시 사용됩니다.
- Render 무료 플랜은 SMTP 포트가 막혀 있어 Gmail 발송도 중계 Worker를 거칩니다(`relay/wrangler.toml`의 `ALLOWED_HOSTS`에 smtp.gmail.com 포함). IMAP 포트는 막혀 있지 않아 수신은 직접 접속합니다.
- 공식 발송 주소(`MAIL_FROM`)가 Gmail 계정의 "다른 주소에서 메일 보내기"에 등록돼 있지 않으면 Gmail이 보낸 사람 주소를 Gmail 주소로 바꿉니다. 회신은 기본적으로 Gmail 계정으로 오도록 Reply-To를 넣습니다(`MAIL_REPLY_TO`로 변경).
- 일반 Gmail 계정의 발송 한도는 하루 약 500통입니다.

- 영업정지 리스트는 업체명 · 도메인 · 이메일 기준으로 대량 발송 시 **자동 제외**됩니다.
- 기광고주는 뉴스레터 발송 대상이며 레퍼런스(신규 영업) 발송에서는 기본 제외됩니다.
- 최초 실행 시 `seed/` 폴더의 영업금지리스트(14,502건)와 기광고주(95건)가 자동 적재됩니다.
- 웹사이트 문의 폼 연동: `POST /api/public/inquiry` (JSON: company, name, email, phone, industry, message, type=문의|진단신청)

## 로컬 실행

```bash
npm install
cp .env.example .env   # 값 채우기
npm start              # http://localhost:3000
```

Node.js 24 이상이 필요합니다 (내장 `node:sqlite` 사용, 네이티브 빌드 없음).

## Render 배포

1. 이 폴더를 GitHub 저장소에 푸시합니다.
2. Render 대시보드 → **New → Blueprint** → 저장소 선택 → `render.yaml`이 자동 인식됩니다.
3. 생성 중 `ADMIN_PASSWORD`, `SMTP_PASS`(hiworks 비밀번호), 필요 시 `NAVER_CLIENT_ID/SECRET` 값을 입력합니다.
4. 배포가 끝나면 `https://weplatform-sales.onrender.com` 형태의 URL로 접속할 수 있습니다.

- 현재 `render.yaml`은 **free 플랜**입니다. 15분 미접속 시 절전되어 첫 접속이 느리고, 재배포 시 업로드 파일/DB가 초기화됩니다(영업금지·기광고주 시드는 자동 재적재). 관리 → 백업으로 주기적으로 JSON 백업을 받아두세요.
- **free 플랜은 SMTP에 직접 접속할 수 없습니다.** Render가 무료 웹 서비스의 외부 SMTP 포트(25·465·587)를 차단하고, 하이웍스는 이 포트로만 메일을 받습니다. 그래서 아래 "발송 중계 서버"를 거쳐 발송합니다 (starter 이상이면 중계 없이 직접 접속 가능).
- **항상 접속** 되려면 결제 카드를 등록한 뒤 `plan: starter`로 바꾸고 `disk` 블록 주석을 해제하고 `DATA_DIR`을 `/var/data`로 바꿔 푸시하면 됩니다.

## 환경변수

`.env.example` 참고. 아래 값은 모두 **관리 → API 관리** 화면에서도 입력할 수 있으며, 화면 설정이 환경변수보다 우선합니다(free 플랜은 재배포 시 화면 설정이 초기화되므로 환경변수에도 등록 권장). 핵심 항목:

| 키 | 설명 |
| --- | --- |
| ADMIN_ID / ADMIN_PASSWORD | 사내 공용 로그인 계정 |
| SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS | hiworks SMTP (smtps.hiworks.com:465, SSL) |
| MAIL_FROM / MAIL_FROM_NAME | 공식 발송 주소 · 표시 이름 |
| DATA_DIR | DB·업로드 파일 저장 경로 (Render 디스크 `/var/data`) |
| BLOCKED_SHEET_CSV / ADVERTISER_SHEET_CSV | 구글 시트 CSV export URL (시트 공유: 링크가 있는 모든 사용자) |
| NAVER_CLIENT_ID / NAVER_CLIENT_SECRET | 네이버 검색 API(쇼핑) 키 – 네이버 DB 수집용 |

## 데이터 수집 관련 안내

- 네이버는 공식 검색 API로 판매처명과 링크를 수집합니다.
- 쿠팡·G마켓 등 다른 플랫폼은 봇 차단으로 자동 수집이 실패할 수 있습니다. 이 경우 작업 현황에 안내가 표시되며, **엑셀 업로드**로 카테고리별 DB를 등록하면 됩니다.

## 메일 수신 (hiworks POP3)

- 받는 메일 서버 `pop3s.hiworks.com:995`(SSL), 보내는 메일 서버 `smtps.hiworks.com:465`(SSL). 아이디는 전체 메일 주소입니다.
- OTP 로그인을 쓰는 계정은 하이웍스 비밀번호가 아니라 **메일 전용 비밀번호**를 써야 합니다 (하이웍스 메일 › 환경설정 › 메일 프로그램 환경 설정 안내 › 메일 전용 비밀번호 설정).
- 서버가 받은편지함을 5분마다 확인합니다(`POP3_POLL_MINUTES`, 0이면 끔). 발송한 주소에서 온 메일은 발송내역의 회신 상태를 "회신"으로 바꾸고 고객 관리에 신규 건으로 등록하며, 반송 메일은 해당 발송 건을 실패로 표시합니다.
- 메일은 서버에서 삭제하지 않고 머리글과 본문 앞부분만 읽습니다. 최초 연결 시에는 최근 100통만 읽습니다.
- 인증이 거부되면 계정 잠금을 막기 위해 설정을 바꾸기 전까지 자동 재시도를 멈춥니다.

## 발송 중계 서버 (Cloudflare Worker)

`relay/` 폴더의 Worker는 사이트가 HTTPS로 넘긴 메일을 `smtps.hiworks.com:465`로 대신 전달하고, 받은편지함(POP3)도 대신 읽어 줍니다. Cloudflare 무료 플랜으로 충분합니다.

1. Cloudflare 계정을 만들고 `cd relay` 후 `npx wrangler login` (브라우저 인증).
2. `npx wrangler deploy` → 출력된 `https://weplatform-mail-relay.<계정>.workers.dev` 주소를 확인.
3. `npx wrangler secret put RELAY_SECRET` 으로 긴 임의 문자열을 등록.
4. 사이트의 관리 → API 관리 → 발송 중계 서버에 주소와 같은 비밀키를 저장하고 "중계 경유 발송 테스트"를 누릅니다. 재배포 후에도 유지되도록 Render 환경변수 `MAIL_RELAY_URL`, `MAIL_RELAY_SECRET`에도 넣어 둡니다.

- Worker는 `ALLOWED_HOSTS`(기본 hiworks)에 있는 서버로만 접속하고, 비밀키가 맞는 요청만 처리합니다.
- 하이웍스 계정·비밀번호는 Worker에 저장하지 않고 요청마다 HTTPS로 전달합니다.
- 하이웍스 메일 서버는 해외 IP의 접속을 받지 않습니다. 그래서 `wrangler.toml`의 `[placement] region = "aws:ap-northeast-2"`로 Worker를 서울 리전에서 실행합니다 (이 설정이 없으면 연결 시간 초과).
- 수신(POP3, `pop3s.hiworks.com:995`)도 같은 Worker를 거칩니다: `/pop3/verify`, `/pop3/uidl`, `/pop3/top`.
- 첨부 포함 메일 한 통의 최대 크기는 40MB입니다.
