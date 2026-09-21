import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { rankLinkCandidates } from "../src/lib/content-analysis";
import { normalizeTitleForMatch } from "../src/lib/title-match";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-internal-links-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
let links: typeof import("../src/lib/internal-links");
let relatedPostsMarkdown: typeof links.relatedPostsMarkdown;
let appendRelatedPostsToBody: typeof links.appendRelatedPostsToBody;
let dbMod: typeof import("../src/lib/db");
let route: typeof import("../src/app/api/drafts/[id]/links/route");
before(async () => {
  links = await import("../src/lib/internal-links");
  ({ relatedPostsMarkdown, appendRelatedPostsToBody } = links);
  dbMod = await import("../src/lib/db");
  route = await import("../src/app/api/drafts/[id]/links/route");
  assert.equal(dbMod.dataDir(), tmpDir);
});
beforeEach(() => {
  dbMod.db().exec("DELETE FROM topics");
});
after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function published(title: string, url: string | null, status = "published", cancelled = false) {
  const conn = dbMod.db();
  const topicId = conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'AI', ?)").run(title, status).lastInsertRowid;
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, '')").run(topicId, title).lastInsertRowid);
  conn.prepare("INSERT INTO posts (draft_id, tistory_url, cancelled_at) VALUES (?, ?, ?)").run(draftId, url, cancelled ? "2026-01-01" : null);
  return draftId;
}

describe("published link sources and API", () => {
  it("retains old canonical guides beyond the former 80/120 limits", () => {
    const oldId = published("Docker 네트워크 가이드", "https://example.tistory.com/1");
    dbMod.db().prepare("UPDATE drafts SET updated_at = '2000-01-01' WHERE id = ?").run(oldId);
    for (let i = 0; i < 130; i++) published(`Gemini 안내 ${i}`, `https://example.tistory.com/${i + 2}`);
    assert.equal(links.publishedLinkSources().length, 131);
    assert.equal(links.linkCandidatesForTopic({ title: "Docker 네트워크", keyword: null, category: "AI" })[0].url, "https://example.tistory.com/1");
    assert.equal(links.backlinkSourcesForNewPost({ title: "Docker 네트워크 설정", keyword: "Docker", category: "AI", url: "https://example.tistory.com/999" })[0].sourceUrl, "https://example.tistory.com/1");
    assert.equal(links.backlinkSourcesForNewPost({ title: "Docker 네트워크", keyword: null, category: "AI", url: "https://example.tistory.com/1/#part" }).length, 0);
  });

  it("only includes published, non-cancelled own-blog URLs and excludes the draft itself", () => {
    const own = published("Claude guide", "https://example.tistory.com/1");
    published("Claude foreign", "https://other.tistory.com/2");
    published("Claude spoof", "https://example.tistory.com.evil.test/2");
    published("Claude unsafe", "javascript:alert(1)");
    published("Claude credentials", "https://user@example.tistory.com/2");
    published("Claude admin", "https://example.tistory.com/manage/posts");
    published("Claude home", "https://example.tistory.com/");
    published("Claude missing", null);
    published("Claude scheduled", "https://example.tistory.com/3", "scheduled");
    published("Claude cancelled", "https://example.tistory.com/4", "published", true);
    assert.equal(links.publishedLinkSources().length, 1);
    assert.deepEqual(links.publishedLinkSources(own), []);
  });

  it("ignores stale related links for API ranking without changing manually chosen links", async () => {
    const draftId = published("Docker 네트워크", "https://example.tistory.com/1");
    published("Claude 사용법", "https://example.tistory.com/2");
    published("Docker 가이드", "https://example.tistory.com/3");
    const body = "Docker 네트워크 본문\n\n## 함께 보면 좋은 글\n- [Claude 사용법](https://example.tistory.com/2)\n";
    dbMod.db().prepare("UPDATE drafts SET body_md = ? WHERE id = ?").run(body, draftId);
    const res = await route.GET(new Request("http://localhost"), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.deepEqual(result.candidates.map((item: { url: string }) => item.url), ["https://example.tistory.com/3"]);
    assert.deepEqual(dbMod.db().prepare("SELECT body_md, revision FROM drafts WHERE id = ?").get(draftId), { body_md: body, revision: 0 });
  });
});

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

  it("does not mistake a fenced example for an existing related section", () => {
    const body = "본문\n\n````markdown\n```\n## 함께 보면 좋은 글\n- 예제\n```\n````\n";
    const once = appendRelatedPostsToBody(body, cands);
    assert.ok(once.startsWith(body));
    assert.match(once, /https:\/\/example.tistory.com\/264/);
    assert.equal(appendRelatedPostsToBody(once, cands), once);
  });

  it("escapes title brackets, backslashes and Markdown markup, and URL parentheses", () => {
    const md = relatedPostsMarkdown([{ title: "Claude [API] \\ *안내*", anchorText: "keyword", url: "https://example.tistory.com/entry/guide(v2)", reason: "topic" }]);
    assert.equal(md, "\n## 함께 보면 좋은 글\n- [Claude \\[API\\] \\\\ \\*안내\\*](https://example.tistory.com/entry/guide%28v2%29)");
    assert.equal(relatedPostsMarkdown([{ title: "bad", url: "javascript:alert(1)", reason: "" }]), "");
  });

  it("never replaces a manually chosen related section", () => {
    const manual = "본문\n\n## 함께 보면 좋은 글\n- [직접 선택](https://example.tistory.com/999)\n";
    assert.equal(appendRelatedPostsToBody(manual, cands), manual);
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
