# Tistory Studio 로컬 운영

## 시작과 종료

```bash
npm run studio
```

브라우저 주소는 기본 `http://localhost:3100`입니다. 종료할 때는 Studio를 실행한
터미널에서 `Ctrl+C`를 한 번 누릅니다. 종료가 멈춘 경우 두 번째 `Ctrl+C`로 강제
종료할 수 있습니다.

## 다른 프로젝트와 포트가 겹칠 때

`.env.local`에서 Studio 전용 포트를 지정합니다.

```env
STUDIO_PORT=3310
GSC_REDIRECT_URI=http://localhost:3310/api/gsc/callback
```

Google Cloud Console의 OAuth redirect URI도 같은 주소로 맞춰야 합니다. Studio는
항상 `127.0.0.1`에만 바인딩됩니다.

## 데이터 위치

기본 데이터는 `~/.tistory-studio` 아래에 저장됩니다.

```text
studio.db                 SQLite DB
backups/                  DB 백업
thumbnails/               글 이미지
failures/                 발행 실패 진단
runtime/                  Worker와 백업 상태
tistory-session.json      Tistory 로그인 세션
```

같은 Studio 복사본을 별도로 운영할 때만 `TISTORY_DATA_DIR`을 서로 다른 경로로
지정합니다. 기존 운영 중에는 데이터 이동 없이 경로를 변경하지 않습니다.

## Worker 확인

`/ops`의 `로컬 운영 상태`에서 Worker heartbeat를 확인합니다. `Worker 연결 없음`이
표시되면 Next 서버만 실행 중일 수 있으므로 Studio를 다시 시작합니다.

```bash
npm run studio
```

실패한 과거 작업은 Ops 이력으로 남습니다. scheduler 작업은 다음 시작 시 새로운
작업을 등록하므로, 환경 설정 오류로 최대 시도를 모두 사용한 작업을 억지로 재시도할
필요는 없습니다.

## Tistory 세션 만료

발행 실패에 세션 만료가 표시되면 Studio를 종료하고 로그인 세션을 갱신합니다.

```bash
npm run tistory:login
npm run studio
```

## 불확실한 발행과 리라이트

최종 저장 요청 이후 결과를 확인하지 못한 작업은 `uncertain`으로 남습니다. 자동
재시도하지 말고 Tistory 관리자에서 제목과 예약 시각 또는 수정 결과를 확인한 뒤
Studio의 `예약 확인`, `미등록 확인`, 리라이트 확인 기능으로 해결합니다.

## 백업

Worker는 시작 시 누락된 자동 백업을 확인하고 매일 로컬 시각 03:00 전후에 DB를
백업합니다. `/ops`에서 최근 자동 백업, 검증 상태, 디스크 여유를 확인할 수 있습니다.

자동 보존 정책은 최근 14일과 이전 8주의 대표 백업입니다. 자동 정리는 `auto-*`만
대상으로 하며 수동 `studio-*`와 복구 전 `pre-restore-*`는 삭제하지 않습니다.

DB 복구는 Worker가 실행 중이거나 durable 작업이 남아 있으면 차단됩니다. 일반적으로
먼저 비파괴 `검증`을 실행하고, 실제 복구가 필요할 때만 Studio를 종료한 상태에서
진행합니다.

## 검증

빠른 확인:

```bash
npm run verify:fast
```

빌드 포함:

```bash
npm run verify
```

Chromium 스모크 포함:

```bash
npm run verify:e2e
```

브라우저 스모크 테스트는 임시 DB와 별도 loopback 포트를 사용하며 외부 API를
호출하지 않습니다.
