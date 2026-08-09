# Tistory Studio

비개발자 대상 한국어 IT/AI 기술 블로그(`example.tistory.com`)를 위한 **콘텐츠 생성 → 검수 → 자동 예약 발행** 운영 스튜디오. Next.js(App Router) 기반 로컬 운영 도구입니다.

## 운영 흐름

```
주제 추천      초안 생성        검수            발행대기        예약 발행
(queued)  →  (drafting →   →  (review)   →  (ready)    →  (scheduled → published)
              thumbnailing)
```

1. **주제 추천**: 트렌드·GSC 데이터 + LLM으로 카테고리별 신규 글감 추천 (오늘 날짜 기준 시의성 반영)
2. **초안 생성**: 토픽 → LLM 본문 생성 → 메인 이미지(gpt-image) 1장 생성. 발행 후보를 **체크박스로 다중 선택해 동시 2개씩** 일괄 생성 가능
3. **검수**: `/edit/[id]`에서 본문·태그·카테고리·대표이미지 편집. "발행대기로" 버튼으로 전환 (메인에서 **일괄 전환**도 가능)
4. **예약 발행**: 메인의 "예약 발행 실행" → 발행대기 글들을 매일 07:00~21:00 균등 분할 슬롯에 배정하고 **Playwright로 티스토리에 예약글 등록**. 계정에 캡차 플래그가 걸려 자동 발행이 막히면 **임시저장 모드**로 전환해 마지막 발행만 사람이 처리합니다([아래](#임시저장-모드-캡차-우회-대신-인계))
5. **자동 완료 처리**: 예약 시각이 지난 글은 메인 조회 시 자동으로 `published` 전환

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
npm run dev      # Next 개발 서버만 (http://localhost:3100)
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

## 현재 검증 상태

- `npm test`: 통과
- `npm run lint`: 통과
- `npm run build`: 통과
- 로컬 스모크 테스트: `/`, `/ops`, `/ops/jobs`, `/ops/failures` 200 OK
- 운영 API 스모크 테스트: `/api/health`, `/api/ops/summary`, `/api/ops/jobs`, `/api/ops/publish-failures`, `/api/publish/plan` 정상 응답
- 5단계 마이그레이션 후 검증된 DB 백업: `studio-2026-07-11T04-02-15-895Z.db`
- Worker 종료·재시작, lease fencing, 초안 재개, 발행 uncertain 방지 테스트 통과

## Audit 상태

- `npm audit fix`로 일반 advisory는 정리했습니다.
- production에 남은 advisory는 Next 내부 `postcss` moderate 2건입니다. 전체 audit에는 `tsx`가 사용하는 Windows 개발 서버 관련 `esbuild` low 1건이 추가로 남습니다.
- 현재 `next`, `@next/env`, `eslint-config-next`는 `16.2.10`으로 맞췄으며, 이 버전도 내부 `postcss@8.4.31`을 고정합니다.
- `npm audit fix --force`는 Next를 `9.3.3`으로 다운그레이드하는 breaking 경로를 제안하므로 적용하지 않습니다.
- Next 패치 릴리스에서 해당 advisory가 해소되면 `next`와 `eslint-config-next`를 같은 버전으로 함께 업데이트하세요.

## npm 스크립트

| 스크립트 | 용도 |
|---|---|
| `npm run dev` | 개발 서버 (포트 3100) |
| `npm run worker` | durable job worker만 실행 |
| `npm run studio` | 개발 서버와 worker를 함께 실행하고 종료 신호 전달 |
| `npm run studio:stop` | 이 저장소의 스튜디오(고아 프로세스 포함)를 확실히 중지 |
| `npm run studio:restart` | 중지 후 재시작 (worker 코드 수정 반영) |
| `npm run build` / `studio:start` | 프로덕션 빌드 / 서버와 worker 통합 실행 |
| `npm run typecheck` | TypeScript 타입 검사 (`tsc --noEmit`) |
| `npm run lint` | ESLint |
| `npm run verify:fast` | 타입 검사 + ESLint + 단위 테스트 |
| `npm run verify` | 빠른 검증 + 프로덕션 빌드 |
| `npm run verify:e2e` | 전체 검증 + 에디터 브라우저 스모크 테스트 |
| `npm run test:e2e` | 임시 DB와 전용 로컬 Next 서버로 에디터 브라우저 스모크 테스트 |
| `npm run seed` | 초기 토픽 시드 |
| `npm run tistory:login` | 티스토리 로그인 세션 저장 (1회) |
| `npm run tistory:inspect` | 티스토리 에디터 DOM 구조 덤프 (셀렉터 디버깅) |
| `npm run backfill:urls` | 발행글 `posts.tistory_url` 백필 (사이트맵 제목 매칭, 일회성) |

브라우저 스모크 테스트는 외부 API를 호출하지 않고 임시 `TISTORY_DATA_DIR`를 사용합니다. Chromium이 없으면 `npx playwright install chromium`을 한 번 실행한 뒤 `npm run test:e2e`를 실행하세요.

## 데이터

- **DB**: SQLite (`~/.tistory-studio/studio.db`, 또는 `TISTORY_DATA_DIR`). 프로젝트 트리 밖에 두어 dev watcher 무한 리컴파일 회피.
- **이미지**: `~/.tistory-studio/thumbnails/<draftId>/main.jpg`
- 주요 테이블: `topics`(상태 머신), `drafts`, `posts`(발행/예약 기록), `draft_thumbnails`, `settings`(하루 발행 개수 등), `gsc_*`

### Durable job worker

- 새 durable job은 SQLite lease와 fencing token으로 한 worker만 실행합니다. 만료된 lease는 남은 시도 횟수에 따라 재대기 또는 실패 처리됩니다.
- 마이그레이션 전 `queue_version = 0` 작업은 읽기 전용 이력으로 유지되며 worker가 claim하지 않습니다.
- worker는 `draft`, `draft.repair`, `editorial.review`, `topics.suggest`, `publish.run`, `publish.verify`, `strategy.measure`, `rewrite.suggest`, `rewrite.apply`, `rewrite.measure`를 처리합니다.
- `publish.run`과 `rewrite.apply`는 SQLite의 `tistory.write` resource lease를 공유하므로 worker 프로세스가 여러 개여도 티스토리 쓰기가 직렬화됩니다.
- 리라이트 수정은 최종 저장 클릭 전에 외부 효과 fence를 기록합니다. 클릭 후 결과를 확인하지 못하면 자동 재시도하지 않고 `uncertain` 상태에서 운영자 확인을 기다립니다.
- worker 시작 시 발행 확인·전략 측정·리라이트 효과 측정을 enqueue하고, 이후 주기적으로 idempotent enqueue합니다. 명시적 재검증 API도 같은 durable queue를 사용합니다.
- worker는 별도 heartbeat를 로컬 runtime 상태에 기록하고, 시작 시 누락된 DB 백업을 확인한 뒤 매일 로컬 시각 03:00 전후에 자동 백업합니다.
- `npm run studio`는 `Ctrl+C` 한 번으로 Next와 worker를 함께 안전 종료합니다. 종료 중 두 번째 `Ctrl+C`는 즉시 강제 종료하고, `STUDIO_SHUTDOWN_TIMEOUT_MS`(기본 30000ms) 뒤에도 남은 프로세스는 자동으로 `SIGKILL`됩니다.

### 옛 worker가 조용히 도는 사고 방지

worker는 핫리로드가 없어 **코드를 고치면 재시작해야** 반영됩니다. 스튜디오를 띄운 터미널을 닫으면 프로세스가 고아(`ppid=1`)로 남아 `Ctrl+C`가 닿지 않고, 그 상태로 3100 포트를 잡고 있어 재시작이 `EADDRINUSE`로 실패합니다. 실제로 이 때문에 나흘 묵은 worker가 계속 발행을 처리한 사고가 있었습니다(2026-07-31). 세 겹으로 막습니다.

- `npm run studio`는 포트가 이미 쓰이면 **어느 pid가 잡고 있는지·고아인지**와 `npm run studio:stop`을 안내하고 시작을 멈춥니다.
- `npm run studio:stop`은 이 저장소 소속 프로세스만 골라(다른 프로젝트의 `next dev`·worker는 제외) 프로세스 그룹째 `SIGTERM` → 8초 후 `SIGKILL`로 정리합니다. 고아도 잡힙니다.
- `POST /api/publish/run`은 배치를 큐에 넣기 전에 **실행 중인 worker 기동 시각과 `src/lib`·`scripts`의 최신 mtime을 비교**합니다. 코드가 더 새로우면 `409 worker_stale`, worker가 없으면 `409 worker_not_running`으로 거부합니다. `/ops`의 Worker 카드에도 "재시작 필요"로 표시됩니다.

## 핵심 모듈

| 경로 | 역할 |
|---|---|
| `src/lib/anthropic.ts` | 본문/추천 LLM 프롬프트 (Bedrock Claude) |
| `src/lib/thumbnails.ts` | 메인 이미지 생성 (gpt-image-2 우선, 실패 시 1.5 폴백) |
| `src/lib/markdown.ts` | 마크다운 → 티스토리용 HTML (체크리스트·다이어그램 스타일링) |
| `src/lib/publish-schedule.ts` | 예약 시각 배정 (07~21시 균등 분할, 빈 슬롯 채우기) |
| `src/lib/tistory-publish.ts` | **Playwright 티스토리 자동 발행/임시저장** (셀렉터는 `SELECTORS` 블록) |
| `src/lib/publish-handoff.ts` | 임시저장 → 사람 발행 인계 결과 반영 (발행 완료/폐기) |
| `src/lib/publish-cleanup.ts` | 발행 바 '초기화' — 끝난 배치의 취소·확인 필요 표시 숨김 (`cleared_at`) |
| `src/lib/tistory-session.ts` | 세션 경로 + **브라우저 없는 유효성 판정** (유효/만료/판정불가 구분) |
| `src/lib/worker-freshness.ts` | 실행 중 worker가 현재 코드인지 검사 (옛 worker 발행 차단) |
| `scripts/studio-stop.mjs` | 이 저장소 스튜디오만 골라 확실히 중지 (고아 포함) |
| `src/app/api/publish/run` | 예약 발행 batch 작업 등록 (진행률은 Worker가 DB에 저장) |
| `src/app/api/publish/handoffs` | 사람의 발행을 기다리는 임시저장 대기열 조회/완료 처리 |
| `src/app/api/publish/cleanup` | 발행 바 화면 정리 (취소·확인 필요 표시 숨김, 남은 개수 반환) |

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

끝난 배치가 남긴 `취소됨`·`확인 필요` 표시는 발행 바의 **초기화** 버튼으로 치웁니다(`POST /api/publish/cleanup`, `src/lib/publish-cleanup.ts`).

- 항목을 삭제하지 않고 `publish_job_items.cleared_at`만 찍어 조회에서 빼므로 이력·감사는 그대로 남습니다.
- 미해결 `확인 필요` **1건**은 `getActivePublishBatch()`의 fallback 때문에 나흘 지난 배치를 활성 배치로 되살려 취소 항목 수십 개를 화면에 붙잡아 둡니다. 이게 화면이 더러워지는 주 경로입니다(2026-08-01: 항목 1건이 배치 4633과 취소 38건을 끌고 있었음).
- **활성 발행 의도(`posts` 행이 `cancelled_at IS NULL AND published_at IS NULL`)가 걸린 `확인 필요`는 자동으로 닫지 않습니다.** 티스토리에 실제로 예약이 걸린 글을 닫으면 다음 배치가 같은 글을 다시 올려 중복 발행이 됩니다. 이런 항목은 개수로 알려주고 사람이 `예약 확인`/`미등록 확인`으로 판정합니다.
- 진행 중 배치의 취소 항목은 진행 화면에 필요하므로 건드리지 않습니다.

## Ops 운영

- `/ops`: 운영 요약, worker heartbeat, 디스크 용량/데이터 사용량, 백업 최신성, 헬스 체크, 발행 검증 대기, 다가오는 예약, GSC 업데이트 큐를 한 화면에서 확인합니다.
- `/ops/jobs`: 작업 이력 상세 페이지입니다. 상태/작업 유형 필터, 실패 작업 재시도, 대기/실행 중 작업 취소, payload/result/error 확인을 제공합니다.
- `/ops/failures`: 발행 실패 이력 상세 페이지입니다. 세션, 셀렉터, 이미지, 예약, 에디터, 네트워크 유형별 다음 조치와 진단 파일 링크를 확인합니다.
- 예약 발행 실행 전 dry-run은 품질 점수, 대표 이미지, HTML 변환, 태그, 티스토리 카테고리 체크를 함께 보여줍니다.
- 신규 초안의 근거·경험·고위험 주장 정책과 레거시 호환 방식은 [`docs/content-safety.md`](docs/content-safety.md)를 참고합니다.
- 초안 생성/예약 발행 실행 전 Bedrock, Azure OpenAI, GSC, Tistory 헬스 체크에 주의 상태가 있으면 확인 경고가 표시됩니다.

## 백업/복구/삭제 주의

- DB 백업은 기본적으로 `~/.tistory-studio/backups` 아래에 저장됩니다. `TISTORY_BACKUP_DIR`로 프로젝트 밖의 다른 로컬 디렉토리나 로컬 마운트 볼륨을 지정할 수 있으며 원격 업로드는 하지 않습니다.
- worker는 시작 시 백업 누락 여부를 확인하고 매일 로컬 시각 03:00 전후에 `auto-*` 백업을 생성합니다. 새 백업의 임시 복사본이 SQLite 무결성/외래키 검사를 통과한 뒤에만 보존 정리를 실행합니다.
- 자동 보존은 `auto-*`에만 적용합니다. 최근 14개 일별 대표본과 그보다 오래된 최대 8개 주별 대표본을 남기며, 수동 `studio-*`와 복구 전 `pre-restore-*`는 자동 삭제하지 않습니다.
- `/ops`의 백업 검증은 OS 임시 디렉토리의 복사본만 열고 현재 DB나 원본 백업을 변경하지 않습니다.
- DB 복구는 현재 DB를 과거 시점으로 되돌립니다. 실행 중인 worker 또는 대기/실행 중 durable job이 있으면 차단되며, 복구 직전 안전 백업을 자동 생성합니다.
- 백업 범위는 SQLite DB뿐입니다. `thumbnails`, `failures`, `tistory-session.json`, 환경 변수와 외부 인증 키는 포함하지 않습니다.
- 백업 삭제는 되돌릴 수 없습니다. 삭제 전 파일명과 생성일을 확인하세요.
- 로그 정리는 성공/취소 작업 이력 30일 초과분과 사용량 로그 180일 초과분만 삭제하며, 실패 기록은 보존합니다.

## 발행 실패 진단

- `/ops/failures`에서 실패 카드의 `metadata`, `screenshot`, `html` 링크를 열어 자동화가 멈춘 지점을 확인합니다.
- `metadata`: 실패 단계와 브라우저 상태 요약을 확인합니다.
- `screenshot`: 티스토리 화면에서 어떤 UI가 떠 있었는지 확인합니다.
- `html`: 셀렉터 변경 여부를 확인합니다. 셀렉터 문제면 `npm run tistory:inspect` 후 `src/lib/tistory-publish.ts`의 `SELECTORS`를 갱신합니다.

## 예약 취소 주의

- 앱에서 예약 취소를 누르면 내부 상태만 `scheduled`에서 `ready`로 되돌아갑니다.
- 티스토리 관리자에 이미 등록된 실제 예약글은 자동 삭제되지 않습니다.
- 중복 발행을 막으려면 예약 취소 직후 티스토리 관리자에서 해당 예약글을 직접 삭제하세요.
- 취소된 글은 메인 화면의 `발행대기` 목록에서 다시 확인하고 재검수/재발행할 수 있습니다.
