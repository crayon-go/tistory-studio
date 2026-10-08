import { db } from "./db";
import { blogUrl } from "./blog-url";
import { listBlogIndex } from "./blog-index";
import {
  normalizedLinkUrl,
  stripRelatedPostsSection,
  rankLinkCandidates,
  type LinkCandidate,
  type LinkSourceRow,
} from "./content-analysis";

// 링크할 만한 본문 길이 — 2026-05 이전 옛 글은 중앙값 421자라 독자를 보내도 얻을 게 없다.
const MIN_LINK_TARGET_CHARS = 1500;

// 발행 완료 + URL이 확보된 글 목록 (내부 링크 소스).
// 이 도구로 만든 글(posts) + 블로그 색인의 기술 글. 색인이 없으면 유입 상위 글 대부분이
// 이 도구 도입 전 글이라 새 글에서 한 번도 링크되지 않는다.
// excludeDraftId가 있으면 해당 초안은 제외.
export function publishedLinkSources(excludeDraftId?: number): LinkSourceRow[] {
  let origin: string;
  try {
    origin = new URL(blogUrl()).origin;
  } catch {
    return [];
  }
  const rows = db()
    .prepare(
      `SELECT d.title, t.category, t.keyword, p.tistory_url
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       JOIN posts p ON p.draft_id = d.id
        WHERE t.status = 'published'
          AND p.tistory_url IS NOT NULL AND p.tistory_url != ''
          AND p.cancelled_at IS NULL
         AND d.id != ?
       ORDER BY d.updated_at DESC, d.id DESC`
    )
    .all(excludeDraftId ?? -1) as LinkSourceRow[];
  // 제외할 초안이 이미 발행됐다면 색인에도 그 글이 있다 — 자기 자신을 링크하지 않게 같이 뺀다.
  const own = db()
    .prepare("SELECT tistory_url FROM posts WHERE draft_id = ? AND tistory_url IS NOT NULL")
    .all(excludeDraftId ?? -1) as { tistory_url: string }[];
  const known = new Set([...rows, ...own].map((row) => normalizedLinkUrl(row.tistory_url)));
  const indexed: LinkSourceRow[] = listBlogIndex({ techOnly: true })
    .filter((post) => post.bodyChars === null || post.bodyChars >= MIN_LINK_TARGET_CHARS)
    .filter((post) => !known.has(normalizedLinkUrl(post.url)))
    .map((post) => ({ title: post.title, category: post.category, keyword: null, tistory_url: post.url }));
  return [...rows, ...indexed].filter((row) => {
    const value = normalizedLinkUrl(row.tistory_url);
    if (!value) return false;
    const url = new URL(value);
    return url.origin === origin && url.pathname !== "/" && !/^\/manage(?:\/|$)/.test(url.pathname);
  });
}

// 새 글 주제와 관련 높은 기존 발행글을 골라 초안 프롬프트에 넣을 후보를 만든다.
export function linkCandidatesForTopic(topic: {
  title: string;
  keyword: string | null;
  category: string;
}): LinkCandidate[] {
  const rows = publishedLinkSources();
  const targetText = `${topic.title} ${topic.keyword ?? ""}`;
  return rankLinkCandidates(targetText, topic.category, rows, 5).filter(
    (c) => c.url
  );
}

// 양방향 내부 링크용 — 특정 '새 글'과 관련 높은 기존 발행글(소스)을 고른다.
// 새 글 자신은 제외하고, 새 글로 향하는 백링크를 넣을 후보 옛 글 목록을 반환.
export interface BacklinkSourceCandidate {
  sourceUrl: string;
  sourceTitle: string;
  anchorText: string; // 옛 글에 넣을 링크의 앵커 (= 새 글을 가리키는 텍스트)
  reason: string;
}

export function backlinkSourcesForNewPost(
  newPost: { title: string; keyword: string | null; category: string; url: string },
  limit = 3
): BacklinkSourceCandidate[] {
  // 후보 = 새 글을 제외한 모든 발행글. 새 글 제목+키워드를 '대상 텍스트'로 보고
  // 각 옛 글이 그와 얼마나 관련 있는지로 점수를 매긴다.
  const rows = publishedLinkSources().filter(
    (row) => normalizedLinkUrl(row.tistory_url) !== normalizedLinkUrl(newPost.url)
  );

  const targetText = `${newPost.title} ${newPost.keyword ?? ""}`;
  const ranked = rankLinkCandidates(targetText, newPost.category, rows, limit);
  // rankLinkCandidates는 '대상과 관련된 행'을 주는데, 여기서 각 행이 곧 링크를 넣을 옛 글이다.
  // 앵커 텍스트는 새 글을 가리키므로 새 글의 '실제 제목'을 쓴다 (키워드로 요약하지 않음).
  const anchor = newPost.title;
  return ranked
    .filter((c) => c.url)
    .map((c) => ({
      sourceUrl: c.url as string,
      sourceTitle: c.title,
      anchorText: anchor,
      reason: c.reason,
    }));
}

// 글 본문(마크다운) 끝에 붙일 '함께 보면 좋은 글' 블록. 후보가 없으면 빈 문자열.
// LLM 대신 코드가 실제 제목으로 최대 3개의 링크를 만든다.
// 발행 시 mdToHtml이 H2 + 불릿 리스트로 변환한다.
export function relatedPostsMarkdown(candidates: LinkCandidate[]): string {
  const usable = candidates.filter((c) => c.title?.trim() && normalizedLinkUrl(c.url)).slice(0, 3);
  if (usable.length === 0) return "";
  const lines = [
    "",
    "## 함께 보면 좋은 글",
    // 앵커는 '실제 글 제목' 그대로. 요약·축약하지 않는다.
    ...usable.map((c) => {
      const title = c.title.replace(/([\\[\]`*_<>])/g, "\\$1").replace(/[\r\n]+/g, " ");
      const url = normalizedLinkUrl(c.url)!.replace(/\(/g, "%28").replace(/\)/g, "%29");
      return `- [${title}](${url})`;
    }),
  ];
  return lines.join("\n");
}

// 본문 끝에 관련 글 블록을 덧붙인다 (이미 같은 블록이 있으면 중복 추가하지 않음).
export function appendRelatedPostsToBody(bodyMd: string, candidates: LinkCandidate[]): string {
  const block = relatedPostsMarkdown(candidates);
  if (!block) return bodyMd;
  if (stripRelatedPostsSection(bodyMd) !== bodyMd) return bodyMd; // 이미 있음
  return `${bodyMd.trimEnd()}\n${block}\n`;
}
