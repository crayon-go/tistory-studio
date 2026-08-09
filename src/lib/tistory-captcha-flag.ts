// 계정에 걸린 카카오 캡차(dkaptcha) 플래그를 브라우저 없이 확인한다.
//
// 캡차는 클라이언트 판단이 아니라 서버가 계정에 걸어둔 상태다. 에디터 페이지
// `/manage/newpost/`의 인라인 config에 `needCaptcha: true|false`로 실려 오고,
// 발행 버튼 핸들러는 `POST /manage/dkaptcha/widgetId`의 응답이 비어 있지 않으면
// 무조건 캡차 레이어를 띄운다(post-editor.min.js). 즉 지문 위장·간격 조절과
// 무관하게 플래그가 켜져 있으면 자동 발행은 100% 막힌다.
//
// 그래서 배치 시작 전에 이걸 한 번 확인해 doomed batch를 즉시 중단한다.
// Playwright를 띄우지 않고 저장된 세션 쿠키만 재사용하므로 1초 안에 끝난다.

import fs from "node:fs";
import { sessionPath, sessionFileExists } from "./tistory-session";
import { blogHost, blogUrl } from "./blog-url";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export interface CaptchaFlagCheck {
  // true = 캡차 강제(자동 발행 불가), false = 정상, null = 판정 실패(네트워크·세션 등)
  flagged: boolean | null;
  detail: string;
}

interface StorageState {
  cookies?: { name: string; value: string; domain: string }[];
}

// storageState에서 요청 대상 호스트에 보낼 쿠키 헤더를 만든다.
function cookieHeader(): string | null {
  if (!sessionFileExists()) return null;
  let state: StorageState;
  try {
    state = JSON.parse(fs.readFileSync(sessionPath(), "utf8")) as StorageState;
  } catch {
    return null;
  }
  const host = blogHost();
  const pairs = (state.cookies ?? [])
    .filter((c) => {
      const domain = c.domain.replace(/^\./, "");
      return host === domain || host.endsWith(`.${domain}`);
    })
    .map((c) => `${c.name}=${c.value}`);
  return pairs.length > 0 ? pairs.join("; ") : null;
}

/**
 * 계정에 캡차 플래그가 걸려 있는지 확인.
 * `needCaptcha`(에디터 HTML)를 1차, `dkaptcha/widgetId` 응답을 2차 근거로 쓴다.
 * 둘 다 못 읽으면 flagged=null — 호출부는 이 경우 배치를 막지 않는다(오탐 방지).
 */
export async function checkCaptchaFlag(): Promise<CaptchaFlagCheck> {
  const cookie = cookieHeader();
  if (!cookie) return { flagged: null, detail: "세션 쿠키를 읽지 못했습니다." };

  const base = blogUrl();
  const headers = { cookie, "user-agent": USER_AGENT, referer: `${base}/` };
  try {
    const res = await fetch(`${base}/manage/newpost/`, { headers, redirect: "manual" });
    if (res.status !== 200) {
      return { flagged: null, detail: `에디터 페이지 응답 ${res.status} — 세션 확인 필요` };
    }
    const html = await res.text();
    const matched = html.match(/needCaptcha:\s*(true|false)/);
    if (matched) {
      return {
        flagged: matched[1] === "true",
        detail: `needCaptcha=${matched[1]}`,
      };
    }

    // config 형식이 바뀐 경우 발행 핸들러와 같은 경로로 직접 물어본다.
    const widget = await fetch(`${base}/manage/dkaptcha/widgetId`, {
      method: "POST",
      headers: { ...headers, referer: `${base}/manage/newpost/` },
      redirect: "manual",
    });
    if (widget.status !== 200) {
      return { flagged: null, detail: `widgetId 응답 ${widget.status}` };
    }
    const token = (await widget.text()).trim();
    return {
      flagged: token.length > 0,
      detail: token.length > 0 ? "widgetId 토큰 발급됨(캡차 강제)" : "widgetId 빈 응답(정상)",
    };
  } catch (error) {
    return {
      flagged: null,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

// 플래그가 켜졌을 때 사용자에게 보여줄 안내. 사람이 캡차를 풀어도 즉시 꺼지지
// 않는다(실측: 12일 이상 유지, 수동 발행마다 계속 표시)는 사실을 명시한다.
export const CAPTCHA_FLAG_MESSAGE =
  "티스토리 계정에 캡차(자동입력 방지) 플래그가 켜져 있어 자동 발행이 차단됩니다. " +
  "이 플래그는 카카오가 어뷰징 방지로 계정에 직접 거는 것이라 코드로 우회할 수 없고, " +
  "사람이 캡차를 풀어도 바로 꺼지지 않습니다(발행량을 줄이고 시간이 지나야 완화). " +
  "그동안은 티스토리 관리자에서 직접 발행해주세요.";
