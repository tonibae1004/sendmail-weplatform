# 위플랫폼 영업 자동화 (사내용)

광고주 DB 수집 → 업종별 레퍼런스/뉴스레터 메일 대량 발송 → 성과 관리까지 한 곳에서 처리하는 사내 웹사이트입니다.

## 기능

| 메뉴 | 기능 |
| --- | --- |
| 대시보드 | 업종별 발송 · 회신 · 거절 · 미응답 성과, 최근 30일 추이, DB 현황 |
| DB수집 | 플랫폼(네이버·쿠팡·G마켓·11번가·옥션·올리브영·에이블리·무신사·알리·테무·컬리·29CM) × 카테고리(대·중·소) 수집, 엑셀 업로드로 업종별 DB 추가, 업체 DB 조회/수정/내보내기 |
| 레퍼런스 | 업종별 레퍼런스 · 뉴스레터 PPT/PDF 등록 및 리스트 관리 |
| 메일 발송 | 레퍼런스 발송(업종 DB + 대량 주소 기입), 뉴스레터 발송(기광고주 대상), 테스트 발송, 발송내역 · 건별 회신 상태 관리 |
| 관리 | 영업정지 리스트(자동 제외), 기광고주, 업종별 고객 엑셀 대량 등록, 업종별 레퍼런스 등록, 고객 문의/진단 신청 실시간 관리, API 관리(네이버 API · SMTP · 구글시트 설정과 연결 테스트), 백업/복원 |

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
