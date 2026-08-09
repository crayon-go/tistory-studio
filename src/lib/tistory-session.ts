// 티스토리 로그인 세션(storageState) 경로와 유효성 검증.
// tistory-publish.ts(발행)와 tistory-auto-login.ts(자동 로그인)가 공유한다.

import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./db";
import { blogHost, blogUrl } from "./blog-url";

// Playwright storageState 파일. 기존 scripts/tistory-login.ts가 저장하던 것과 동일 경로.
export function sessionPath(): string {
  return path.join(dataDir(), "tistory-session.json");
}

export function sessionFileExists(): boolean {
  return fs.existsSync(sessionPath());
}

// 카카오/티스토리 로그인 페이지로 리다이렉트되면 세션이 죽은 것으로 본다.
export function isLoginRedirect(url: string): boolean {
  return /auth\/login|accounts\.kakao|kauth\.kakao/.test(url);
}

export interface SessionCheck {
  ok: boolean;
  detail: string;
  // 판정 근거를 남긴다. "네트워크 오류로 확인 못함"과 "만료 확인"을 섞으면
  // 멀쩡한 세션을 두고 재로그인을 안내하게 된다(2026-07-31 실측 사고).
  reason: "valid" | "expired" | "no_file" | "unknown";
  checkedAt: string;
}

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

interface StorageState {
  cookies?: { name: string; value: string; domain: string }[];
}

/**
 * storageState 쿠키로 블로그 호스트에 보낼 Cookie 헤더를 만든다.
 * tistory-captcha-flag.ts와 같은 방식 — 브라우저 없이 세션을 검증하기 위한 것.
 */
export function sessionCookieHeader(): string | null {
  if (!sessionFileExists()) return null;
  let state: StorageState;
  try {
    state = JSON.parse(fs.readFileSync(sessionPath(), "utf8")) as StorageState;
  } catch {
    return null;
  }
  const host = blogHost();
  const pairs = (state.cookies ?? [])
    .filter((cookie) => {
      const domain = cookie.domain.replace(/^\./, "");
      return host === domain || host.endsWith(`.${domain}`);
    })
    .map((cookie) => `${cookie.name}=${cookie.value}`);
  return pairs.length > 0 ? pairs.join("; ") : null;
}

/**
 * 저장된 세션이 살아 있는지 확인한다. 파일 존재만 보지 않고 서버 응답으로 판정한다.
 *
 * Playwright를 띄우지 않고 관리자 페이지에 HTTP 요청만 보낸다(실측: 200 = 유효,
 * 302 → `/auth/login` = 만료). 브라우저 기동이 없어 1초 안에 끝나므로 화면에서
 * 상시 노출할 수 있고, 발행 배치 앞단에서도 부담 없이 호출한다.
 *
 * 네트워크 실패는 `reason: "unknown"`으로 구분해 돌려준다 — 호출부가 이걸
 * "만료"로 오해하면 멀쩡한 세션에 재로그인을 안내하게 된다.
 */
export async function verifyTistorySession(): Promise<SessionCheck> {
  const checkedAt = new Date().toISOString();
  const cookie = sessionCookieHeader();
  if (!cookie) {
    return sessionFileExists()
      ? { ok: false, detail: "세션 파일에 블로그 쿠키가 없습니다.", reason: "expired", checkedAt }
      : { ok: false, detail: "세션 파일 없음", reason: "no_file", checkedAt };
  }
  try {
    const base = blogUrl();
    const response = await fetch(`${base}/manage/posts/`, {
      headers: { cookie, "user-agent": USER_AGENT, referer: `${base}/` },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 200) {
      return { ok: true, detail: "관리자 페이지 접근 확인", reason: "valid", checkedAt };
    }
    const location = response.headers.get("location") ?? "";
    if (isLoginRedirect(location)) {
      return { ok: false, detail: "세션 만료 — 로그인 페이지로 리다이렉트됨", reason: "expired", checkedAt };
    }
    // 200도 로그인 리다이렉트도 아니면 티스토리 쪽 일시 오류일 수 있다. 만료로 단정하지 않는다.
    return { ok: false, detail: `관리자 페이지 응답 ${response.status}`, reason: "unknown", checkedAt };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
      reason: "unknown",
      checkedAt,
    };
  }
}
