# Tistory Studio

비개발자 대상 한국어 IT/AI 기술 블로그(`example.tistory.com`)를 위한 **콘텐츠 생성 → 자동 예약 발행** 운영 스튜디오. Next.js(App Router) 기반 로컬 운영 도구입니다.

## 운영 흐름

```
[새 주제 추천] ─ 자동 ─────────────────────────────────→  [예약 발행 실행]
주제 추천      초안 생성                     발행대기         예약 발행
(queued)  →  (drafting → thumbnailing)  →  (ready)    →  (scheduled → published)
                         └ 필수 항목 누락 시 review(확인 필요)
```

사람이 누르는 버튼은 **새 주제 추천**과 **예약 발행 실행** 두 개입니다.

1. **주제 추천**: 트렌드·GSC 데이터 + LLM으로 카테고리별 신규 글감 추천 (오늘 날짜 기준 시의성 반영). 추천을 커밋하는 같은 트랜잭션에서 새 주제 전부의 초안 작업을 등록합니다(수확 실험 중에는 등록하지 않음)
2. **초안 생성**: worker가 동시 3개씩 토픽 → LLM 본문 생성 → 자동 수리·편집 평가 → 대표 이미지 `main`과 선택적 본문 삽화 `body1`·`body2`·`outro` 생성. 대표 이미지만 필수입니다
3. **발행대기 자동 전환**: 생성이 끝나면 발행 필수조건(본문·검증된 대표 이미지·카테고리·script 금지)을 검사해 바로 `ready`로 올립니다. 통과하지 못한 글은 `review`에 남고 메인 `생성 진행`에 사유가 표시됩니다. `/edit/[id]`에서 고친 뒤 "발행대기로"를 누르면 같은 검사를 다시 거칩니다. 생성이 실패한 주제는 카드의 "다시 생성"으로 재시도합니다
4. **예약 발행**: 메인의 "예약 발행 실행" → 발행대기 글들을 매일 07:00~21:00 균등 분할 슬롯에 배정하고 **Playwright로 티스토리에 예약글 등록**. 계정에 캡차 플래그가 걸려 자동 발행이 막히면 **임시저장 모드**로 전환해 마지막 발행만 사람이 처리합니다([아래](#임시저장-모드-캡차-우회-대신-인계))
5. **발행 검증**: 예약 시각 경과만으로 완료 처리하지 않습니다. Worker가 RSS와 공개 페이지의 발행 근거를 확인해 `published`로 전환합니다. 불확실한 제출은 운영자가 먼저 확인합니다.

Google 검색 등록에는 티스토리 사이트맵(`/sitemap.xml`)과 Search Console의 URL 검사를 사용합니다. Google Indexing API는 일반 블로그를 지원하지 않아 자동 요청과 서비스 계정 키 로딩을 제거했습니다. 기존 `GOOGLE_INDEXING_KEY_FILE/JSON` 값은 사용하지 않으며 GSC OAuth 데이터 수집은 그대로 유지합니다. 사이트맵 제출이나 URL 검사 요청도 실제 색인을 보장하지 않습니다.

### 콘텐츠 구성과 미리보기

- 편집기의 **발행 구성 미리보기**는 본문·이미지·광고의 공통 배치 규칙을 사용합니다. 실제 광고를 호출하지 않고 광고 자리만 표시하며, 스킨과 광고 노출·크기까지 재현하지는 않습니다.
- 대표 이미지는 첫 문단 뒤에 둡니다. 내용이 있는 본문 섹션이 3개 이상일 때만 첫·중간·마지막 섹션을 설명하는 선택적 삽화를 생성하고 해당 섹션 뒤에 배치합니다. 코드 예시 속 제목과 관련 글 목록은 섹션 개수에 포함하지 않습니다.
- 삽화 프롬프트는 배정된 섹션의 내용을 사용하고, 글 전체에서 같은 색 체계를 유지합니다. 장식용 네온·3D 방패 대신 개념·비교·절차를 설명하며, 실제 화면이나 실측 결과를 만들어내지 않도록 지시합니다. 생성된 그림의 정확성은 직접 검수해야 합니다.
- 관련 글은 같은 카테고리만으로 추천하지 않습니다. 확인된 발행 URL 중 주제가 실제로 겹치는 글을 최대 3개 연결하며, 새 초안에서는 본문 자동 수정 후 관련 글을 붙이고 AI 내용 검토를 진행합니다. 기존 글의 수동 링크는 자동 교체하지 않습니다.
- 저장된 이미지와 이미 발행된 글은 새 프롬프트로 자동 재생성·수정되지 않습니다. 짧은 글에서 생략한 캐시 이미지는 본문이 길어지면 다시 사용할 수 있지만, 현재 내용과 맞는지는 검수해야 합니다.

## 요구사항

- Node.js 22 (`.nvmrc` 기준, Next.js 최소 요구사항은 20.9+)
- AWS Bedrock 접근 (Claude 본문 생성) — Bedrock API 키
- Azure OpenAI (gpt-image 이미지 생성)
- 티스토리(카카오) 계정 — 자동 발행용

## 설정

1. `.nvmrc`의 Node.js 22 활성화:
   ```bash
   nvm install
   nvm use
   node --version
   ```
2. lockfile 기준 의존성 설치 + Playwright 브라우저:
   ```bash
   npm ci
   npx playwright install chromium
   ```
3. `.env.local.example`을 `.env.local`로 복사 후 값 채우기 (AWS/Azure/GSC/티스토리)
4. 초기 토픽 시드(선택):
   ```bash
   npm run seed
   ```
5. 티스토리 로그인 세션 1회 저장 (자동 발행 전 필수):
   ```bash
   npm run tistory:login
   ```
   → 열리는 브라우저에서 카카오 로그인 후 터미널에서 Enter. 세션은 `~/.tistory-studio/tistory-session.json`에 저장됩니다.

## 실행

```bash
npm run studio   # Next 개발 서버 + durable job worker
npm run dev      # studio와 동일: Next 개발 서버 + worker
npm run dev:web  # 웹 전용, worker 없음 (http://localhost:3100)
```

Studio 서버는 보안을 위해 `127.0.0.1`에만 바인딩됩니다. 현재 컴퓨터의
`http://localhost:3100`에서만 접근할 수 있으며, 다른 기기에서 사용할 수 없습니다.
다른 로컬 프로젝트가 3100 포트를 사용하면 `.env.local`의 `STUDIO_PORT`를 변경할 수
있습니다. 이 경우 `GSC_REDIRECT_URI`와 Google OAuth redirect URI의 포트도 같은 값으로
맞춰야 합니다. 데이터까지 완전히 분리하려면 `TISTORY_DATA_DIR`도 프로젝트 전용 경로로
지정하세요.

자동 발행 과정을 눈으로 보며 디버깅하려면:
```bash
TISTORY_HEADFUL=1 npm run studio          # 브라우저 표시 + 동작당 800ms 지연
TISTORY_HEADFUL=1 TISTORY_SLOWMO=0 npm run studio   # 표시하되 지연 없음
```

## 운영 전 체크리스트

- 일상 운영과 장애 대응은 [`docs/operations.md`](docs/operations.md)를 참고합니다.
- `npm run verify`로 타입 검사, ESLint, 단위 테스트, 프로덕션 빌드를 모두 통과했는지 확인합니다.
- 브라우저까지 검증할 때는 Chromium 설치 후 `npm run verify:e2e`를 실행합니다.
- `/api/health`에서 Bedrock, Azure OpenAI, GSC, Tistory 상태를 확인합니다.
- Bedrock이 `down`이고 API 키 인증 실패 메시지가 보이면 `.env.local`의 `AWS_BEARER_TOKEN_BEDROCK` 값을 확인한 뒤 dev 서버를 재시작합니다.
- Tistory 세션은 파일 존재·나이가 아니라 **관리자 페이지 응답으로** 판정합니다(브라우저 없이 HTTP 요청 1회, 200=유효 / `auth/login` 리다이렉트=만료). `로그인 유효`면 재로그인이 필요 없고, `세션 만료`일 때만 세션 패널이나 `npm run tistory:login`으로 갱신합니다. 네트워크 실패는 `판정 실패`로 따로 표시하며 만료로 단정하지 않습니다 — 이 둘을 섞으면 멀쩡한 세션을 두고 재로그인을 반복하게 됩니다.
- `/ops`에서 발행 검증 대기, 다가오는 예약, DB 백업 상태를 확인합니다.
- 실제 예약 발행 전 메인의 `스케줄 미리보기`로 dry-run 체크를 확인합니다.
- 예약 취소를 수행했다면 티스토리 관리자에서 실제 예약글을 직접 삭제했는지 확인합니다.

## 검증 기록과 적용 범위

문서 정렬 기준: 2026-09-20 KST, HEAD `81d7e3640131f9f21cfe1e6993debdede31e616e`와 미커밋 코드 변경. 이는 테스트·보안 감사 통과 기록이 아닙니다. 과거 통과 내역이나 백업 파일명으로 현재 상태를 판정하지 않습니다.

검증 시 `date -u`, `git rev-parse HEAD`, `git status --short`, 실행 명령·종료 코드·실패 내용을 함께 기록하세요. `npm run verify`는 타입 검사·lint·단위 테스트·빌드·배포 파일 목록 검사이며, 보안 감사는 별도 `npm audit` / `npm audit --omit=dev` 결과를 날짜와 함께 남깁니다. 이 문서는 현재 advisory 개수나 해소 여부를 단정하지 않습니다. `npm audit fix --force`는 변경 내용을 검토하지 않고 실행하지 마세요.

`.github/workflows/verify.yml`은 Node.js 22에서 `npm ci`, typecheck, lint, unit test, build와 배포 파일 목록 검사를 실행합니다. 단위 테스트는 `NODE_ENV=test`와 임시 데이터 경로를 사용하며 Chromium은 필요 없습니다. 운영 비밀키·로그인 세션을 넣지 않고, worker·실제 발행·배포는 실행하지 않습니다. CI 결과는 해당 실행의 SHA에만 해당합니다.

로컬 검증의 실행 조건과 결과는 [운영 문서의 검증 기록](docs/operations.md#검증-기록)에 남깁니다. 로컬 검증 통과와 GitHub Actions 실행, 실제 운영 발행 성공은 구분합니다.

**현재 롤아웃 주의**: 소스 수정은 기존 공개 글이나 실행 중 worker를 갱신하지 않습니다. Worker는 운영자가 작업 상태를 확인한 뒤 재시작해야 합니다. 기존 공개 글의 제목·본문·이미지·광고는 별도 검수와 명시적 수정 없이는 그대로입니다. 미확정 운영 기록을 일괄 완료 처리하지 않습니다. 기존 본문 광고 교정은 사용자 요청으로 보류 중이며, 별도 재개 요청 전에는 실행하지 않습니다. [`교정 기록과 재개 절차`](docs/ad-client-correction.md), [`운영 절차`](docs/operations.md), [`수동 체크리스트`](docs/manual-blog-setup.md)를 구분해 확인하세요.

## npm 스크립트

| 스크립트 | 용도 |
|---|---|
| `npm run dev` | 개발 서버 + durable job worker (studio와 동일) |
| `npm run dev:web` | 웹 전용 개발 서버 (포트 3100), worker 없음 |
| `npm run worker` | durable job worker만 실행 |
| `npm run studio` | 개발 서버와 worker를 함께 실행하고 종료 신호 전달 |
| `npm run studio:stop` | 이 저장소의 스튜디오(고아 프로세스 포함)를 확실히 중지 |
| `npm run studio:restart` | 중지 후 재시작 (worker 코드 수정 반영) |
| `npm run build` / `studio:start` | 프로덕션 빌드 / 서버와 worker 통합 실행 |
| `npm run typecheck` | TypeScript 타입 검사 (`tsc --noEmit`) |
| `npm run lint` | ESLint |
| `npm run verify:fast` | 타입 검사 + ESLint + 단위 테스트 |
| `npm run verify` | 빠른 검증 + 프로덕션 빌드 + 배포 파일 목록 검사 |
| `npm run verify:traces` | 빌드 목록에 로컬 데이터·자격 파일·과거 산출물이 섞이지 않았는지 검사 |
| `npm run verify:e2e` | 전체 검증 + 에디터 브라우저 스모크 테스트 |
| `npm run test:e2e` | 임시 DB와 전용 로컬 Next 서버로 에디터 브라우저 스모크 테스트 |
| `npm run test:e2e -- --production` | 같은 격리 환경에서 빌드 후 `next start`로 전체 브라우저 검사, CI에서 사용 |
| `npm run test:e2e -- --history-only` | 같은 격리 환경에서 편집 저장·이미지 응답·화면 이동의 경계 사례를 집중 검증 |
| `npm run seed` | 초기 토픽 시드 |
| `npm run tistory:login` | 티스토리 로그인 세션 저장 (1회) |
| `npm run tistory:inspect` | 티스토리 에디터 DOM 구조 덤프 (셀렉터 디버깅) |
| `npm run tistory:diagnose-publish` | 최종 버튼 trial 검사 + 브라우저 쓰기 요청 차단, 실제 저장·발행 없음 |
| `npm run harvest:monetize` | 원격 공개 HTML/GSC를 읽는 수익화 후보 점검; `--apply`는 의도적으로 차단 |
| `npm run backfill:urls` | 발행글 `posts.tistory_url` 백필 (사이트맵 제목 매칭, 일회성) |

단위 테스트는 `npm test`로 실행합니다. 시작 스크립트가 모듈을 불러오기 전에 임시 데이터·HOME 경로를 만들고 운영 인증정보와 경로 설정을 제외합니다. 프로젝트의 `.env*` 설정을 읽지 않으며, 종료 시 자기 임시 경로만 정리합니다. 특정 파일은 `npm test -- tests/content-safety.test.ts`, 리포터는 `npm test -- --test-reporter=dot`처럼 지정합니다. 테스트 모드의 DB는 OS 임시 경로여야 하고 백업 경로는 해당 데이터 폴더의 하위여야 합니다. 운영 경로·DB 심볼릭 링크·백업 경로의 심볼릭 링크 이탈은 거부합니다.

브라우저 스모크 테스트도 같은 격리 설정으로 별도 Next 서버를 실행합니다. 브라우저의 외부 요청과 서버의 Node fetch/HTTP/socket 외부 서비스 요청을 차단하며, 서버에는 로컬 통신과 Google 폰트 다운로드만 허용합니다. Next 개발 서버의 버전 조회는 오프라인 응답으로 대체합니다. 이는 테스트용 가드이며 일반적인 OS 파일·네트워크 샌드박스는 아닙니다. Chromium이 없으면 `npx playwright install chromium`을 한 번 실행한 뒤 `npm run test:e2e`를 실행하세요.

GitHub Actions는 기존 타입·린트·단위·빌드·파일 목록 검사와 별도 작업에서 Chromium을 설치하고 프로덕션 브라우저 검사를 실행하도록 구성되어 있습니다. 모델 호출·티스토리 발행은 CI에 포함하지 않습니다. 개발 모드의 React/Next 성능 측정 오류가 비즈니스 검증에 섞이지 않도록 CI는 `--production`을 사용합니다.

## 데이터

- **DB**: SQLite (`~/.tistory-studio/studio.db`, 또는 `TISTORY_DATA_DIR`). 프로젝트 트리 밖에 두어 dev watcher 무한 리컴파일 회피.
- **이미지**: `~/.tistory-studio/thumbnails/<draftId>/<slot>.<storageKey>.jpg`. 새 이미지는 별도 파일로 저장하고 DB가 현재 파일을 가리킵니다. 기존 `main.jpg` 등 구형 파일도 읽습니다.
- 주요 테이블: `topics`(상태 머신), `drafts`, `posts`(발행/예약 기록), `draft_thumbnails`, `settings`(하루 발행 개수 등), `gsc_*`

### Durable job worker

- 새 durable job은 SQLite lease와 fencing token으로 한 worker만 실행합니다. 만료된 lease는 남은 시도 횟수에 따라 재대기 또는 실패 처리됩니다.
- 마이그레이션 전 `queue_version = 0` 작업은 읽기 전용 이력으로 유지되며 worker가 claim하지 않습니다.
- worker는 `draft`, `draft.repair`, `editorial.review`, `topics.suggest`, `publish.run`, `publish.verify`, `strategy.measure`, `rewrite.suggest`, `rewrite.apply`, `rewrite.measure`를 처리합니다.
- `publish.run`과 `rewrite.apply`는 SQLite의 `tistory.write` resource lease로 외부 쓰기를 직렬화합니다. 운영 진입점은 같은 데이터 폴더에 worker 하나만 허용하며 중복 실행은 scheduler/claim 전에 거부합니다. 실행 중 `runtime/worker-lock.sqlite`를 삭제하거나 바꾸지 마세요. 이 잠금은 기본 DB를 잠그지 않으며 정상 종료나 프로세스 사망 시 해제됩니다.
- 리라이트 수정은 최종 저장 클릭 전에 외부 효과 fence를 기록합니다. 클릭 후 결과를 확인하지 못하면 자동 재시도하지 않고 `uncertain` 상태에서 운영자 확인을 기다립니다.
- 명시적 리라이트 재시도는 새 시도 ID와 payload를 사용하며 이전 제출·확인 이력을 유지합니다. 이미 적용된 같은 작업/revision 또는 삭제된 작업의 과거 시도는 되살리지 않습니다. 주제/로그 삭제로 제거되는 원격 처리 기록은 `deleted_remote_effects`에 보존해 오래된 백업으로 해당 이력이 지워지는 복구를 막습니다.
- worker 시작 시 발행 확인·전략 측정·리라이트 효과 측정을 enqueue하고, 이후 주기적으로 idempotent enqueue합니다. 명시적 재검증 API도 같은 durable queue를 사용합니다.
- worker는 별도 heartbeat를 로컬 runtime 상태에 기록하고, 시작 시 누락된 DB 백업을 확인한 뒤 매일 로컬 시각 03:00 전후에 자동 백업합니다.
- `npm run studio`는 `Ctrl+C` 한 번으로 Next와 worker를 함께 안전 종료합니다. 종료 중 두 번째 `Ctrl+C`는 즉시 강제 종료하고, `STUDIO_SHUTDOWN_TIMEOUT_MS`(기본 30000ms) 뒤에도 남은 프로세스는 자동으로 `SIGKILL`됩니다.

### 옛 worker가 조용히 도는 사고 방지

worker는 핫리로드가 없어 **코드를 고치면 재시작해야** 반영됩니다. 스튜디오를 띄운 터미널을 닫으면 프로세스가 고아(`ppid=1`)로 남아 `Ctrl+C`가 닿지 않고, 그 상태로 3100 포트를 잡고 있어 재시작이 `EADDRINUSE`로 실패합니다. 실제로 이 때문에 나흘 묵은 worker가 계속 발행을 처리한 사고가 있었습니다(2026-07-31). 세 겹으로 막습니다.

- `npm run studio`는 포트가 이미 쓰이면 **어느 pid가 잡고 있는지·고아인지**와 `npm run studio:stop`을 안내하고 시작을 멈춥니다.
- `npm run studio:stop`은 이 저장소 소속 프로세스만 골라(다른 프로젝트의 `next dev`·worker는 제외) 프로세스 그룹째 `SIGTERM` → 8초 후 `SIGKILL`로 정리합니다. 고아도 잡힙니다.
- `POST /api/publish/run`은 배치를 큐에 넣기 전에 **실행 중인 worker 기동 시각과 `src/lib`·`scripts/worker.ts`·`envConfig.ts`의 최신 mtime을 비교**합니다. 코드가 더 새로우면 `409 worker_stale`, worker가 없으면 `409 worker_not_running`으로 거부합니다. `/ops`의 Worker 카드에도 "재시작 필요"로 표시됩니다. 무관한 점검 스크립트는 비교하지 않으며, 환경변수·의존성 변경 후 재시작은 별도로 필요합니다.

## 핵심 모듈

| 경로 | 역할 |
|---|---|
| `src/lib/anthropic.ts` | 본문/추천 LLM 프롬프트 (Bedrock Claude) |
| `src/lib/thumbnails.ts` | 대표·본문 이미지 생성 (기본 gpt-image-2.5-sunburst, 실패 시 1.5 폴백, env로 배포명 설정) |
| `src/lib/markdown.ts` | 마크다운 → 티스토리용 HTML (체크리스트·다이어그램 스타일링) |
| `src/lib/publish-schedule.ts` | 예약 시각 배정 (07~21시 균등 분할, 빈 슬롯 채우기) |
| `src/lib/tistory-publish.ts` | **Playwright 티스토리 자동 발행/임시저장** (셀렉터는 `SELECTORS` 블록) |
| `src/lib/publish-handoff.ts` | 임시저장 → 사람 발행 인계 결과 반영 (발행 완료/폐기) |
| `src/lib/publish-cleanup.ts` | 발행 바 초기화: 끝난 배치의 취소·판정된 잔여 표시만 숨김, 미해결 uncertain 보존 |
| `src/lib/tistory-session.ts` | 세션 경로 + **브라우저 없는 유효성 판정** (유효/만료/판정불가 구분) |
| `src/lib/worker-freshness.ts` | 실행 중 worker가 현재 코드인지 검사 (옛 worker 발행 차단) |
| `scripts/studio-stop.mjs` | 이 저장소 스튜디오만 골라 확실히 중지 (고아 포함) |
| `src/app/api/publish/run` | 예약 발행 batch 작업 등록 (진행률은 Worker가 DB에 저장) |
| `src/app/api/publish/handoffs` | 사람의 발행을 기다리는 임시저장 대기열 조회/완료 처리 |
| `src/app/api/publish/cleanup` | 발행 바 화면 정리 (미해결 확인 필요는 보존, 남은 개수 반환) |

## 티스토리 자동 발행 주의사항

`src/lib/tistory-publish.ts`의 셀렉터는 티스토리 에디터의 **비공개 라이브 DOM**에 의존합니다. 티스토리가 에디터를 변경하면 발행이 깨질 수 있으며, 그때는:

1. `npm run tistory:inspect`로 현재 DOM 구조를 덤프
2. `SELECTORS` 블록의 셀렉터를 실제 구조에 맞게 수정

발행 실패 시 콘솔의 `[tistory:...]` 로그로 어느 단계에서 멈췄는지 확인하고, 진단 덤프(`~/.tistory-studio/failures/`)의 스크린샷·HTML을 봅니다.

> ⚠️ 자동 발행은 카카오 로그인 세션에 의존합니다. 세션 만료 시 `npm run tistory:login`을 다시 실행하세요.

### 캡차(dkaptcha) 플래그

"최종 발행 클릭"에서 카카오 캡차가 뜬다면 브라우저 설정 문제가 아닙니다. 카카오가 **계정에** 캡차 플래그를 걸어둔 상태이며, 에디터 페이지가 `needCaptcha: true`를 실어 보내고 발행 버튼이 `POST /manage/dkaptcha/widgetId`로 토큰을 받아 캡차 레이어를 강제합니다. 서버가 페이지 로드 전에 결정하므로 UA·지문·발행 간격 조절로는 우회할 수 없습니다.

```bash
npm run tistory:captcha    # 플래그 상태 확인 (브라우저 없이 1초)
```

> ⚠️ 캡차 감지(`detectCaptcha`)는 **`dkaptcha` 고유 마커만** 봅니다. 본문 텍스트에서 `/captcha/i`를 찾는 방식은 쓰면 안 됩니다 — 티스토리 에디터 페이지는 캡차가 없어도 `<head>`의 구글 recaptcha 스크립트와 인라인 JS의 `CommentCaptcha` 문자열 때문에 **항상** 그 패턴에 걸립니다. 실제로 이 오탐이 정상 저장된 임시저장을 전부 실패로 뒤집었습니다(2026-07-31). 진단 덤프로 회귀 검증하려면 `htmlHasCaptcha(html)`을 쓰세요.

플래그가 켜져 있으면 **자동 발행** 배치는 시작 시점에 프리플라이트 체크(`src/lib/tistory-captcha-flag.ts`)에서 즉시 중단됩니다. 사람이 캡차를 풀어도 플래그는 바로 꺼지지 않고, 고객센터도 임의 해제를 하지 않습니다. 이때는 아래 **임시저장 모드**로 운영합니다.

### 임시저장 모드 (캡차 우회 대신 인계)

임시저장 저장(`POST /manage/drafts`)은 발행(`POST /manage/post.json`)과 달리 캡차 게이트를 타지 않습니다. 이를 이용해 자동화가 할 수 있는 데까지 하고 마지막 발행만 사람에게 넘깁니다.

메인 발행 바의 **방식** 토글에서 `임시저장`을 선택하면:

1. 자동화가 이미지 업로드·제목·카테고리·태그·본문·작성 체류까지 마치고 **티스토리 임시저장함에 저장**합니다(`saveDraftPost`). 발행은 하지 않으므로 `posts` 행도, topic 상태 전환도 없습니다.
2. 발행 바 아래 **"사람이 발행할 임시저장 N개"** 대기열이 뜹니다. 티스토리 에디터 → 하단 임시저장 개수 버튼 → 글 선택 → **예약 시각 지정 → 발행(캡차 1회)**. 임시저장 payload에는 예약 시각이 담기지 않으므로 시각은 직접 입력해야 하며, 대기열이 계획 시각을 그대로 복사할 수 있는 형태로 보여줍니다. 글당 약 1분.
3. 발행을 끝냈으면 대기열에서 **발행 완료** → 예약글 기록이 만들어지고 topic이 `scheduled`로 넘어가 이후 RSS 검증이 `published`까지 자동 확정합니다. 여러 건을 한 번에 넘길 때는 대기열 헤더의 **모두 발행 완료**를 씁니다. 글을 안 올리기로 했으면 **폐기** → topic이 `ready`로 남아 다음 배치에 다시 포함됩니다(티스토리 임시저장함에서도 직접 삭제하세요).

- 하루 개수는 발행 바에서 1~5개로 선택합니다. 임시저장 모드는 하루 발행 한도(50개) 대신 **임시저장함 상한 100개**(90일 보관)에 걸립니다.
- 저장 성공/실패는 **`POST /manage/drafts` 응답만으로** 판정합니다(`classifyDraftSave`). 저장된 뒤의 페이지 상태로 결과를 뒤집으면 티스토리에는 글이 들어갔는데 앱은 실패로 기록해 인계 대기열에서 사라지고, 다음 배치가 같은 글을 다시 저장해 임시저장함에 중복이 쌓입니다(2026-07-31 사고). 캡차는 **저장이 실패했을 때 원인을 설명하는 용도로만** 확인합니다.
- 임시저장까지 끝나고 사람의 발행을 기다리는 글은 topic이 `ready`에 남지만 다음 배치에 다시 잡히지 않습니다(중복 방지).
- 방식은 배치 등록 시점에 고정됩니다. 실행 중 설정을 바꿔도 이미 큐에 들어간 항목의 처리 방식은 바뀌지 않습니다.
- **발행 완료는 아무것도 묻지 않습니다.** 예약 시각은 앱이 계획한 값을 서버가 그대로 쓰고(`normalizeScheduledAt`), URL은 예약글이라 아직 없는 게 정상이며 RSS 검증이 제목 매칭으로 채웁니다. **폐기**만 티스토리에서 직접 삭제해야 하는 비가역 안내 때문에 확인을 받습니다.

### 발행 바 초기화

끝난 배치의 취소 표시와 명시적으로 판정된 잔여 표시만 발행 바의 **초기화** 버튼으로 치웁니다(`POST /api/publish/cleanup`, `src/lib/publish-cleanup.ts`).

- 항목을 삭제하지 않고 `publish_job_items.cleared_at`만 찍어 조회에서 빼므로 이력·감사는 그대로 남습니다.
- **미해결 `확인 필요`는 `posts` 행 유무와 관계없이 숨기거나 미등록 처리하지 않습니다.** 임시저장도 외부 쓰기입니다. 이전에 숨겨졌던 미해결 항목은 다시 표시될 수 있습니다.
- 티스토리 임시저장함과 글 목록을 확인한 뒤 `예약 확인`·`임시저장 확인`·`미등록 확인`으로 판정합니다. 상세 입력 조건은 [`운영 절차`](docs/operations.md#불확실한-발행과-리라이트)를 따릅니다.
- 진행 중 배치의 취소 항목은 진행 화면에 필요하므로 건드리지 않습니다.

## Ops 운영

- `/ops`: 운영 요약, worker heartbeat, 디스크 용량/데이터 사용량, 백업 최신성, 헬스 체크, 발행 검증 대기, 다가오는 예약, GSC 업데이트 큐를 한 화면에서 확인합니다.
- `/ops/jobs`: 작업 이력 상세 페이지입니다. 상태/작업 유형 필터, 실패 작업 재시도, 대기/실행 중 작업 취소, payload/result/error 확인을 제공합니다.
- `/ops/failures`: 발행 실패 이력 상세 페이지입니다. 세션, 셀렉터, 이미지, 예약, 에디터, 네트워크 유형별 다음 조치와 진단 파일 링크를 확인합니다.
- 예약 발행 실행 전 dry-run은 품질 점수, 대표 이미지, HTML 변환, 태그, 티스토리 카테고리 체크를 함께 보여줍니다.
- 품질 점수·근거 감사·편집 평가는 참고 정보이며 자동 발행대기 전환을 막지 않습니다. 최종 발행 필수조건은 비어 있지 않은 제목·본문, 검증된 대표 이미지 `main`, 티스토리 카테고리와 본문 HTML의 script 금지입니다. 세션·worker·외부 쓰기 안전장치는 별도로 적용됩니다.
- Markdown `##`가 렌더링된 `h3` 경계에도 본문 삽화가 배치됩니다. 대표 이미지 업로드/최종 마크업 확인 실패는 발행을 중단하며, 선택적 삽화 실패를 대표 이미지 성공으로 대신하지 않습니다. 기존 공개 글은 자동 수정하지 않습니다.
- `/ops`의 `본문 광고 설정`에서 **본인 AdSense 계정으로 확인한 게시자 ID와 그 계정의 슬롯을 한 쌍으로** 저장합니다. 형식 검사나 `adsenseEnabled`는 소유권·광고 게재 확인이 아닙니다. 두 값을 모두 비워 저장하면 삽입이 꺼지며 환경변수 폴백이 되살아나지 않습니다. 기존 글과 티스토리 자체 광고 인벤토리는 변경하지 않습니다.
- 신규 초안의 근거·경험·고위험 주장 정책과 레거시 호환 방식은 [`docs/content-safety.md`](docs/content-safety.md)를 참고합니다.
- 새 주제 추천(초안 생성까지 이어짐)/예약 발행 실행 전 Bedrock, Azure OpenAI, GSC, Tistory 헬스 체크에 주의 상태가 있으면 확인 경고가 표시됩니다.

## 백업/복구/삭제 주의

- DB 백업은 기본적으로 `~/.tistory-studio/backups` 아래에 저장됩니다. `TISTORY_BACKUP_DIR`로 프로젝트 밖의 다른 로컬 디렉토리나 로컬 마운트 볼륨을 지정할 수 있으며 원격 업로드는 하지 않습니다.
- worker는 시작 시 백업 누락 여부를 확인하고 매일 로컬 시각 03:00 전후에 `auto-*` 백업을 생성합니다. 새 백업의 임시 복사본이 SQLite 무결성/외래키 검사를 통과한 뒤에만 보존 정리를 실행합니다.
- 자동 보존은 `auto-*`에만 적용합니다. 최근 14개 일별 대표본과 그보다 오래된 최대 8개 주별 대표본을 남기며, 수동 `studio-*`와 복구 전 `pre-restore-*`는 자동 삭제하지 않습니다.
- `/ops`의 백업 검증은 OS 임시 디렉토리의 복사본만 열고 현재 DB나 원본 백업을 변경하지 않습니다.
- DB 복구는 현재 DB를 과거 시점으로 되돌립니다. 실행 중인 worker 또는 대기/실행 중 durable job이 있으면 차단되며, 복구 직전 안전 백업을 자동 생성합니다. 복구본의 미완료 외부 쓰기 작업은 격리되어 발행/리라이트 결과가 `uncertain`으로 남습니다. 원격 상태를 직접 대조하고 명시적으로 복구하기 전에는 재시도하지 마세요.
- 백업 범위는 SQLite DB뿐입니다. `thumbnails`, `failures`, `tistory-session.json`, 환경 변수와 외부 인증 키는 포함하지 않습니다.
- 백업 삭제는 되돌릴 수 없습니다. 삭제 전 파일명과 생성일을 확인하세요.
- 로그 정리는 성공/취소 작업 이력 30일 초과분과 사용량 로그 180일 초과분만 삭제하며, 실패 기록은 보존합니다.

## 발행 실패 진단

- `/ops/failures`에서 실패 카드의 `metadata`, `screenshot`, `html` 링크를 열어 자동화가 멈춘 지점을 확인합니다.
- `metadata`: 실패 단계와 브라우저 상태 요약을 확인합니다.
- `screenshot`: 티스토리 화면에서 어떤 UI가 떠 있었는지 확인합니다.
- `html`: 셀렉터 변경 여부를 확인합니다. 셀렉터 문제면 `npm run tistory:inspect` 후 `src/lib/tistory-publish.ts`의 `SELECTORS`를 갱신합니다.

## 예약 취소 주의

- 앱의 예약 취소는 내부 상태를 `scheduled`에서 `ready`로 되돌리는 작업입니다. API는 원격 삭제 확인(`remoteDeletionConfirmed: true`)과 확인 메모를 요구합니다.
- 티스토리 관리자에 이미 등록된 실제 예약글은 자동 삭제되지 않습니다.
- 중복 발행을 막으려면 먼저 티스토리 관리자에서 해당 예약글을 직접 삭제하고 확인한 뒤 앱에서 예약 취소를 처리하세요. 결과가 불확실하면 취소로 우회하지 말고 확인 필요 항목을 판정합니다.
- 취소된 글은 메인 화면의 `발행대기` 목록에서 다시 확인하고 재검수/재발행할 수 있습니다.
