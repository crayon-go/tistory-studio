import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rankLinkCandidates } from "../src/lib/content-analysis";
import { relatedPostsMarkdown, appendRelatedPostsToBody } from "../src/lib/internal-links";
import { normalizeTitleForMatch } from "../src/lib/title-match";

describe("rankLinkCandidates", () => {
  const rows = [
    {
      title: "맥북 터미널 입문 — 비개발자 첫 걸음",
      category: "개발 & 기술/개발 환경",
      keyword: "맥북 터미널",
      tistory_url: "https://example.tistory.com/300",
    },
    {
      title: "용산 맛집 후기",
      category: "일상/맛집",
      keyword: "용산 맛집",
      tistory_url: "https://example.tistory.com/224",
    },
  ];

  it("scores same-category and keyword-mentioned posts higher", () => {
    const out = rankLinkCandidates(
      "Claude Code 설치하려면 맥북 터미널을 먼저 열어야 합니다",
      "개발 & 기술/개발 환경",
      rows
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].url, "https://example.tistory.com/300");
    assert.match(out[0].reason, /같은 카테고리/);
  });

  it("drops unrelated posts", () => {
    const out = rankLinkCandidates("전혀 무관한 본문", "AI & LLM/Claude · Anthropic", rows);
    assert.equal(out.length, 0);
  });
});

describe("relatedPostsMarkdown / appendRelatedPostsToBody", () => {
  const cands = [
    { title: "AI로 부동산 매물 비교하기 — 시세·교통·학군 자동 정리", url: "https://example.tistory.com/264", reason: "같은 카테고리" },
    { title: "AI 가계부 5분 만에 끝내기 — 카드명세서 자동 분석법", url: "https://example.tistory.com/265", reason: "주제 유사" },
    { title: "AI 여행 계획 짜기, 항공·숙소·일정 한 번에", url: "https://example.tistory.com/266", reason: "주제 유사" },
    { title: "넷째 글", url: "https://example.tistory.com/267", reason: "주제 유사" },
  ];

  it("empty without candidates", () => {
    assert.equal(relatedPostsMarkdown([]), "");
  });

  it("uses the FULL real title as anchor and caps at 3", () => {
    const md = relatedPostsMarkdown(cands);
    assert.match(md, /## 함께 보면 좋은 글/);
    assert.match(md, /\[AI로 부동산 매물 비교하기 — 시세·교통·학군 자동 정리\]\(https:\/\/example\.tistory\.com\/264\)/);
    assert.equal((md.match(/^- \[/gm) ?? []).length, 3);
  });

  it("appends to body and is idempotent", () => {
    const body = "# 제목\n\n본문.\n";
    const once = appendRelatedPostsToBody(body, cands);
    assert.match(once, /## 함께 보면 좋은 글/);
    const twice = appendRelatedPostsToBody(once, cands);
    assert.equal((twice.match(/## 함께 보면 좋은 글/g) ?? []).length, 1);
  });
});

describe("normalizeTitleForMatch", () => {
  it("matches tistory entity-escaped titles", () => {
    assert.equal(
      normalizeTitleForMatch("Rust 5분 입문 &amp;mdash; 왜 다들 Rust로 갈아타나"),
      normalizeTitleForMatch("Rust 5분 입문 — 왜 다들 Rust로 갈아타나")
    );
  });

  it("matches middot variants", () => {
    assert.equal(
      normalizeTitleForMatch("Vector DB 5분 정리 &mdash; Pinecone&middot;Chroma 차이"),
      normalizeTitleForMatch("Vector DB 5분 정리 — Pinecone·Chroma 차이")
    );
  });
});
