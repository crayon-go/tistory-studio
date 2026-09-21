# 의존성 업데이트 검증

## 진행 위치

전체 5단계 중 1~4단계 완료, 5단계 진행 중입니다. 이 기록은 마지막 단계의 4개 작업 중 **1번: 의존성 취약점 업데이트**의 완료 기록입니다. 파일 추적 경고, Google Indexing API 용도 정리, 최종 변경·GitHub CI 검증은 아직 남아 있습니다.

## 변경 범위

| 패키지 | 이전 | 적용 |
|---|---|---|
| next | 16.2.10 | 16.3.5 |
| @next/env | 16.2.10 | 16.3.5 |
| eslint-config-next | 16.2.10 | 16.3.5 |
| sharp | 0.34.5 | 0.35.4 |
| tsx | 4.21.0 | 4.23.15 |

React/React DOM 19.2.4, TypeScript 5.9.3, ESLint 9.39.4, Bedrock SDK 0.29.1, googleapis 171.4.0, better-sqlite3 12.9.0, Playwright 1.60.0은 유지했습니다. 새 프레임워크 기능이나 코드 변환 도구를 적용하지 않았습니다.

Sharp의 ESM 타입 변경에 맞춰 `sharp.Metadata` 대신 named type import `Metadata`를 사용했습니다. 실제 macOS arm64 환경은 Sharp 0.35.4, libvips 8.18.6, libheif 1.23.2의 네이티브 prebuild를 로드합니다.

취약한 하위 의존성은 기존 상위 패키지의 허용 범위 안에서 갱신했습니다: baseline-browser-mapping 2.11.25, brace-expansion 1.1.21/5.0.12, browserslist 4.29.0, js-yaml 4.3.2, qs 6.16.0, postcss 8.5.23, nanoid 3.3.19, esbuild 0.28.2.

실행한 설치 명령:

```bash
npm install --no-fund
npm update baseline-browser-mapping brace-expansion browserslist js-yaml qs --no-fund
npm ci --no-fund
npm prune --no-fund
```

`npm ci`로 lockfile 재설치를 검증했습니다. 강제 업데이트, overrides, SDK/React/TypeScript의 메이저 업데이트는 하지 않았습니다.

## 검증 결과

- 변경 전 전체 npm audit: 취약 패키지 10개(critical 1, high 6, moderate 2, low 1).
- 변경 후 `npm audit --json`, `npm audit --omit=dev --json`: 모두 0건. 이는 조회 시점의 advisory 결과이며 취약점 부재를 영구 보장하지 않습니다.
- `npm run verify:fast`: 타입 검사·ESLint 통과, 단위 테스트 666개 통과, 실패·스킵 0.
- `npm run test:e2e`: 임시 DB와 mock을 사용한 25개 시나리오 통과.
- `build/dependency-verified-20260921` 격리 프로덕션 빌드 통과, 45개 정적 생성 항목 완료. Next 16.3의 기본 TypeScript CLI 검사로 테스트를 포함한 프로젝트를 검사했으며 `ignoreBuildErrors`를 켜지 않았습니다.
- 기존 실제 생성 JPEG 6장을 새 Sharp로 두 번씩 검사했습니다. 모두 디코딩·크기·빈 이미지 검사에 통과했고 파일 바이트·SHA-256·수정 시각은 바뀌지 않았습니다. 새 모델 이미지 호출은 하지 않았습니다.
- 기본 개발 서버 타입 파일 `next-env.d.ts`를 검증 전 내용으로 복원했습니다.

남아 있는 비차단 경고:

- 빌드의 `worker-freshness.ts` 동적 파일 탐색이 전체 프로젝트를 추적한다는 경고 1건은 그대로입니다. 다음 2번 작업에서 처리합니다.
- `prebuild-install`, `node-domexception`의 사용 중단 안내가 설치 시 표시됩니다. 이번 보안 업데이트와 별개의 기존 상위 의존성 경고입니다.
- npm 10 설치 트리에서 다른 플랫폼용 Sharp WASM 하위 패키지 일부가 `extraneous`로 표시됩니다. 해당 항목은 lockfile에 optional로 기록돼 있고 `npm ci`/`npm prune` 후에도 같은 상태입니다. 실제 macOS 실행은 WASM이나 전역 libvips가 아니라 네이티브 prebuild를 사용함을 확인했습니다. 이를 없애기 위해 불필요한 직접 의존성이나 강제 버전을 추가하지 않았습니다.

## 운영 반영

진행 중 작업이 없는 것을 확인한 뒤 로컬 스튜디오를 중지하고 설치했습니다. 공개 티스토리 블로그는 중지하거나 수정하지 않았습니다.

- 사전 백업: `studio-2026-09-21T07-21-02-748Z.db`, 무결성·외래키 검사 통과.
- 재시작: `2026-09-21T07:34:09Z`, Next 16.3.5, worker PID 80320. 이후 재시작하면 PID는 달라집니다.
- 주소: `http://127.0.0.1:3100`, worker `running`, 코드 `fresh`, stale job 0.
- 로그: `~/.tistory-studio/runtime/studio-2026-09-21-dependencies.log`.
- 운영 페이지·API 14개 요청이 HTTP 200을 반환했고, 홈·편집·Ops의 콘솔 오류·경고·가로 넘침과 변경 요청은 없었습니다.
- 핵심 데이터 해시는 변경 전후 `e873545b6b054ed710449f3bb29915b029118138255dd275d3e86edce9d0844c`로 동일합니다. 현재 주제 1개·초안 1개·게시 기록 0개의 사용자 정리 상태를 유지했습니다.
- Bedrock·Azure·GSC와 피드 연결은 정상 응답했습니다. 티스토리 세션은 만료 상태로 확인됐으며 발행 전 재로그인이 필요합니다. 이번 작업에서는 로그인 재시도나 인증 설정 변경을 하지 않았습니다.
- Google 색인 API 상태는 자격 설정 확인일 뿐 지원 용도나 실제 색인 결과의 검증이 아닙니다.
- 새 글 생성·발행·기존 글 수정·광고 교정·커밋·푸시는 하지 않았습니다.

## 다음 작업

남은 단계는 마지막 5단계 1개이며, 그 안의 작업 3개가 남아 있습니다.

1. 5단계 2/4: 빌드 파일 추적 범위 경고 해소.
2. 5단계 3/4: Google Indexing API의 일반 블로그 용도 정리.
3. 5단계 4/4: 최종 변경 검토와 GitHub CI 검증. 커밋·푸시는 명시적 요청 후 진행.

기존 광고 교정 183개 글·364곳은 별도 보류 상태를 유지합니다.
