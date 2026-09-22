// 발행된 티스토리 글의 현재 제목·도입부를 가볍게 가져온다(개선안 생성용).
// 본문 수정은 Playwright가 담당하고, 여기서는 LLM 컨텍스트용 텍스트만 추출한다.

import { userAgentTag } from "./brand";
import { rewritePostIdFromUrl } from "./post-edit-rewrite";

export interface FetchedPost {
  title: string;
  intro: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export async function fetchPostTitleIntro(url: string): Promise<FetchedPost> {
  if (rewritePostIdFromUrl(url) === null) {
    throw new Error("Rewrite target must be an article on the configured TISTORY_BLOG_URL.");
  }
  const res = await fetch(url, {
    // Fail closed on redirects, including cross-origin and private destinations.
    redirect: "manual",
    headers: {
      "User-Agent":
        `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ${userAgentTag()}`,
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`글 HTML 조회 실패: HTTP ${res.status}`);
  const html = await res.text();

  // 제목: og:title 우선, 없으면 <title>의 앞부분
  let title = "";
  const og = html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i);
  if (og?.[1]) title = decodeEntities(og[1]).trim();
  if (!title) {
    const t = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (t?.[1]) title = decodeEntities(t[1]).split("::")[0].trim();
  }

  // 도입부: og:description(티스토리가 본문 앞부분을 자동 추출) 우선
  let intro = "";
  const desc = html.match(
    /<meta\s+property=["']og:description["']\s+content=["']([^"']*)["']/i
  );
  if (desc?.[1]) intro = decodeEntities(desc[1]).trim();
  if (!intro) {
    const nameDesc = html.match(
      /<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i
    );
    if (nameDesc?.[1]) intro = decodeEntities(nameDesc[1]).trim();
  }

  return { title, intro: intro.slice(0, 600) };
}
