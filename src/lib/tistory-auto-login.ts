// 티스토리(카카오) 자동 로그인 — 저장된 자격증명으로 Playwright 로그인 후 세션 저장.
//
// 흐름: tistory.com/auth/login → 'a.link_kakao_id' 클릭 → accounts.kakao.com 로그인 폼
//       → id/pw 입력 → 제출 → tistory.com 리다이렉트 확인 → storageState 저장.
//
// 캡차/2단계/간편로그인 등 봇이 못 푸는 화면이 뜨면 '빠른 실패'하고 수동 로그인을 안내한다.
// 연속 실패 시 백오프로 무한 재시도를 막는다.

import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./db";
import { getCredentials } from "./tistory-credentials";
import { sessionPath, isLoginRedirect } from "./tistory-session";
import { launchStealth, newStealthPage, humanType, humanPause, detectCaptcha } from "./browser-stealth";
import { blogUrl } from "./blog-url";

const HEADFUL = process.env.TISTORY_HEADFUL === "1";

// ── 카카오 로그인 폼 셀렉터 (2026-07 라이브 검증) ──
// ⚠️ #loginId--1 / #password--2 의 숫자 suffix는 React 동적 ID라 바뀔 수 있어
//    name 속성으로 잡는다.
const SEL = {
  tistoryKakaoButton: "a.link_kakao_id",
  idInput: "input[name='loginId']",
  pwInput: "input[name='password']",
  submitButton: "button.submit[type='submit'], button.btn_g.highlight.submit",
};

// ── 백오프: 연속 실패 시 재시도 간격을 늘린다 ──
const BACKOFF_PATH = () => path.join(dataDir(), "tistory-login-backoff.json");
const MAX_CONSECUTIVE_FAILURES = 3; // 이 이상이면 잠금(수동 개입 필요)
const BASE_BACKOFF_MIN = 5;

interface BackoffState {
  failures: number;
  lastFailureMs: number;
}

function readBackoff(): BackoffState {
  try {
    return JSON.parse(fs.readFileSync(BACKOFF_PATH(), "utf8")) as BackoffState;
  } catch {
    return { failures: 0, lastFailureMs: 0 };
  }
}

function recordFailure(nowMs: number): void {
  const prev = readBackoff();
  const next: BackoffState = { failures: prev.failures + 1, lastFailureMs: nowMs };
  fs.mkdirSync(path.dirname(BACKOFF_PATH()), { recursive: true });
  fs.writeFileSync(BACKOFF_PATH(), JSON.stringify(next), { mode: 0o600 });
}

export function clearLoginBackoff(): void {
  try {
    fs.rmSync(BACKOFF_PATH(), { force: true });
  } catch {
    // 없음 — 무시
  }
}

// 남은 쿨다운(ms). 0이면 즉시 재시도 가능. Infinity면 잠금(수동 필요).
export function autoLoginCooldownMs(nowMs: number): number {
  const state = readBackoff();
  if (state.failures === 0) return 0;
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) return Infinity;
  const waitMin = BASE_BACKOFF_MIN * 2 ** (state.failures - 1);
  const elapsed = nowMs - state.lastFailureMs;
  return Math.max(0, waitMin * 60_000 - elapsed);
}

export type AutoLoginCode =
  | "ok"
  | "no-credentials"
  | "cooldown"
  | "captcha"
  | "two-factor"
  | "bad-credentials"
  | "error";

export interface AutoLoginResult {
  ok: boolean;
  code: AutoLoginCode;
  message: string;
}

export interface AutoLoginOptions {
  nowMs: number;
  headed?: boolean;
}

// 로그인 시도 후 화면을 분석해 봇이 못 푸는 상황을 분류.
async function classifyBlock(page: import("playwright").Page): Promise<AutoLoginCode | null> {
  // 캡차는 dkaptcha 등 실측 셀렉터까지 보는 공용 감지기 사용.
  if (await detectCaptcha(page)) return "captcha";
  return (await page.evaluate(`(() => {
    var body = (document.body && document.body.textContent || "").replace(/\\s+/g, " ");
    if (/2단계 인증|인증번호|카카오톡에서 확인|새로운 기기|기기 등록/.test(body)) return "two-factor";
    if (/비밀번호가 일치하지 않|가입되지 않은|아이디 또는 비밀번호|정보가 정확하지 않/.test(body)) return "bad-credentials";
    return null;
  })()`)) as AutoLoginCode | null;
}

export async function runAutoLogin(opts: AutoLoginOptions): Promise<AutoLoginResult> {
  const cred = getCredentials();
  if (!cred) {
    return { ok: false, code: "no-credentials", message: "저장된 자격증명이 없습니다. 아이디/비밀번호를 먼저 저장하세요." };
  }
  const cooldown = autoLoginCooldownMs(opts.nowMs);
  if (cooldown === Infinity) {
    return { ok: false, code: "cooldown", message: `연속 로그인 실패로 잠금 상태입니다. 수동 로그인(npm run tistory:login) 후 다시 시도하세요.` };
  }
  if (cooldown > 0) {
    return { ok: false, code: "cooldown", message: `로그인 재시도 대기 중입니다. ${Math.ceil(cooldown / 60_000)}분 후 다시 시도하세요.` };
  }

  const headed = opts.headed ?? HEADFUL;
  const { browser, context } = await launchStealth({ headless: !headed });
  try {
    const page = await newStealthPage(context, { headless: !headed });

    // 1) 티스토리 로그인 진입 → 카카오계정 로그인 버튼
    await page.goto("https://www.tistory.com/auth/login", { waitUntil: "domcontentloaded", timeout: 30000 });
    await humanPause(page, 700, 1500, 1);
    await page.locator(SEL.tistoryKakaoButton).first().click({ timeout: 8000 });
    await page.waitForURL(/accounts\.kakao\.com/, { timeout: 15000 });
    await humanPause(page, 900, 1800, 2);

    // 2) 아이디/비밀번호 입력 (문자별 랜덤 딜레이 — 사람처럼)
    await humanType(page, SEL.idInput, cred.id);
    await humanPause(page, 300, 700, 3);
    await humanType(page, SEL.pwInput, cred.password);
    await humanPause(page, 300, 700, 4);

    // 3) 제출
    await page.locator(SEL.submitButton).first().click({ timeout: 8000 });
    await humanPause(page, 2500, 3500, 5);

    // 4) 봇 차단 화면 분류(캡차/2단계/자격증명 오류)
    const block = await classifyBlock(page);
    if (block) {
      recordFailure(opts.nowMs);
      const messages: Record<string, string> = {
        captcha: "카카오가 캡차를 요구합니다. 수동 로그인(npm run tistory:login)이 필요합니다.",
        "two-factor": "카카오 2단계 인증이 필요합니다. 수동 로그인(npm run tistory:login)이 필요합니다.",
        "bad-credentials": "아이디 또는 비밀번호가 올바르지 않습니다. 자격증명을 다시 저장하세요.",
      };
      return { ok: false, code: block, message: messages[block] ?? "로그인에 실패했습니다." };
    }

    // 5) 티스토리로 돌아왔는지(로그인 성공) 확인 — 관리자 페이지 접근으로 검증
    await page.goto(`${blogUrl()}/manage/posts/`, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForTimeout(1500);
    if (isLoginRedirect(page.url())) {
      recordFailure(opts.nowMs);
      // 리다이렉트 시점에도 차단 화면일 수 있으니 한 번 더 분류
      const late = await classifyBlock(page);
      if (late) {
        const messages: Record<string, string> = {
          captcha: "카카오가 캡차를 요구합니다. 수동 로그인이 필요합니다.",
          "two-factor": "카카오 2단계 인증이 필요합니다. 수동 로그인이 필요합니다.",
          "bad-credentials": "아이디 또는 비밀번호가 올바르지 않습니다.",
        };
        return { ok: false, code: late, message: messages[late] ?? "로그인 실패" };
      }
      return { ok: false, code: "error", message: "로그인 후에도 인증되지 않았습니다. 수동 로그인이 필요할 수 있습니다." };
    }

    // 6) 세션 저장
    await context.storageState({ path: sessionPath() });
    clearLoginBackoff();
    return { ok: true, code: "ok", message: "로그인 성공 — 세션을 저장했습니다." };
  } catch (error) {
    recordFailure(opts.nowMs);
    return { ok: false, code: "error", message: error instanceof Error ? error.message : String(error) };
  } finally {
    await browser.close().catch(() => {});
  }
}
