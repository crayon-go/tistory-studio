// 자동화 작업(발행 등) 시작 전 티스토리 세션을 보장하는 게이트.
// 세션이 유효하면 통과, 만료/없음이면 저장된 자격증명으로 자동 로그인 시도.
//
// publish worker가 실제 Playwright 작업 전에 호출한다.

import { getCredentialStatus } from "./tistory-credentials";
import { verifyTistorySession, sessionFileExists } from "./tistory-session";
import { runAutoLogin, autoLoginCooldownMs } from "./tistory-auto-login";

export interface EnsureSessionResult {
  ok: boolean;
  reloggedIn: boolean;
  message: string;
}

// 최근 성공 확인을 짧게 캐시해 매번 브라우저를 안 띄우게 한다(ok만 캐시).
const VERIFY_OK_TTL_MS = 60_000;
let lastVerifiedOkMs = 0;

export interface EnsureSessionOptions {
  nowMs?: number;
  onStep?: (message: string) => void;
  // true면 최근 성공 캐시를 무시하고 실제 검증한다.
  force?: boolean;
}

export async function ensureTistorySession(opts: EnsureSessionOptions = {}): Promise<EnsureSessionResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const step = opts.onStep ?? (() => {});

  // 1) 빠른 경로: 최근에 유효 확인됐으면 통과
  if (!opts.force && lastVerifiedOkMs && nowMs - lastVerifiedOkMs < VERIFY_OK_TTL_MS) {
    return { ok: true, reloggedIn: false, message: "세션 유효(캐시)" };
  }

  // 2) 세션 파일이 있으면 실제 유효성 검증
  if (sessionFileExists()) {
    step("티스토리 세션 확인 중");
    const check = await verifyTistorySession();
    if (check.ok) {
      lastVerifiedOkMs = nowMs;
      return { ok: true, reloggedIn: false, message: "세션 유효" };
    }
    lastVerifiedOkMs = 0;
    if (check.reason === "unknown") {
      return { ok: false, reloggedIn: false, message: `Session verification is inconclusive; automatic login skipped: ${check.detail}` };
    }
    step(`세션 만료 감지: ${check.detail}`);
  } else {
    step("티스토리 세션 없음");
  }

  // 3) 만료/없음 → 자격증명 있으면 자동 로그인
  const status = getCredentialStatus();
  if (!status.saved) {
    return {
      ok: false,
      reloggedIn: false,
      message: "티스토리 세션이 없고 저장된 자격증명도 없습니다. 세션 패널에서 자격증명을 저장하거나 npm run tistory:login을 실행하세요.",
    };
  }

  const cooldown = autoLoginCooldownMs(nowMs);
  if (cooldown === Infinity) {
    return { ok: false, reloggedIn: false, message: "연속 로그인 실패로 잠금 상태입니다. 수동 로그인(npm run tistory:login)이 필요합니다." };
  }
  if (cooldown > 0) {
    return { ok: false, reloggedIn: false, message: `로그인 재시도 대기 중(${Math.ceil(cooldown / 60_000)}분 후 가능).` };
  }

  step("저장된 자격증명으로 자동 로그인 시도");
  const login = await runAutoLogin({ nowMs });
  if (login.ok) {
    lastVerifiedOkMs = nowMs;
    return { ok: true, reloggedIn: true, message: "자동 로그인 성공" };
  }
  return { ok: false, reloggedIn: false, message: login.message };
}

// 테스트/수동 무효화용.
export function resetSessionVerifyCache(): void {
  lastVerifiedOkMs = 0;
}
