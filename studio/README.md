# 위플랫폼 스튜디오

평판 · 소재 제작 · 광고 데이터 통합 대시보드. 프런트(`index.html`, `app.js`, `data.js`, `style.css`)와 백엔드(`server.js`)로 구성됩니다.
백엔드가 없으면(정적 호스팅) 프런트가 자동으로 **로컬 데모 모드**(브라우저 저장, 샘플 로그인)로 동작합니다.

## 배포 (Cloudflare Workers · 무료)

현재 운영 주소: https://weplatform-studio.tonibae1004.workers.dev

```powershell
cd studio/worker
npx wrangler deploy
```

`studio/worker/index.js`가 /api/*를 처리하고 `studio/public`이 화면입니다. 데이터는 Workers KV, 광고 지표는 6시간마다 자동 갱신됩니다. 비밀값은 `npx wrangler secret put 이름`으로 넣습니다(필수: `STUDIO_SESSION_SECRET`). `studio/server.js`(Node)는 로컬 개발용입니다.

## 실행 (로컬 Node)

```powershell
node studio/server.js
```

기본 계정 `weplatform01`(직원) · `bobw01`(고객사)은 해시로 내장돼 있어 바로 로그인됩니다. **운영 전 비밀번호를 바꾸려면** 아래 환경변수를 설정하세요(설정하면 내장 값 대신 사용). `NODE_ENV=production`에서는 `STUDIO_SESSION_SECRET`이 필수입니다.

`STUDIO_PW_WEPLATFORM01`, `STUDIO_PW_BOBW01`, `STUDIO_SESSION_SECRET`

## 환경변수 (비밀 값은 코드·채팅에 적지 말고 서버 환경변수에만)

| 변수 | 용도 |
| --- | --- |
| `STUDIO_PORT` | 포트 (기본 3300) |
| `STUDIO_DATA_FILE` | 상태 저장 파일 (기본 `data/studio.json`). Render 무료 플랜은 디스크가 초기화되므로 유료 디스크 또는 DB 필요 |
| `NAVER_SEARCHAD_KEY` / `_SECRET` / `_CUSTOMER` | 검색량 조회 (네이버 검색광고 키워드 도구) — 구현됨 |
| `IG_USER_ID` (+ `META_ACCESS_TOKEN`) | 인스타그램 계정 자동 분석·해시태그 인기게시물. 우리 쪽 인스타그램 비즈니스 계정 ID와 `instagram_basic`·`pages_read_engagement` 권한 토큰 필요. 대상은 공개 비즈니스/크리에이터 계정 |
| `SLACK_WEBHOOK_URL` | 긴급 VOC Slack 알림 — 구현됨 |
| `HIGGSFIELD_API_KEY` | 이미지·영상 생성 — 어댑터 자리만 있음 (`/api/generate/:kind`) |
| `GOOGLE_ADS_DEVELOPER_TOKEN`, `META_ACCESS_TOKEN`, `GA4_PROPERTY_ID`, `KAKAO_ALIMTALK_KEY` | 연동 상태 표시만 구현, 데이터 수집은 미구현 |

## API

`POST /api/login` · `POST /api/logout` · `GET /api/me` · `GET /api/state` · `PUT /api/state/:key` · `GET /api/integrations` · `GET /api/keywords?q=` · `POST /api/notify` · `POST /api/generate/:kind`

고객사 계정은 자기 브랜드 데이터만 받고, `lib/events/camps/ugc/noti/inboxState/kwHist` 키만 저장할 수 있습니다.

## 알려진 한계

- 콘텐츠·일정 등 일부 데이터는 아직 브랜드별로 분리 저장되지 않아 고객사 저장이 전체 값을 덮어씁니다.
- 광고 지표·리뷰·UGC·인플루언서·경쟁사 소재는 아직 샘플 데이터입니다.
