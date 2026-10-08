import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-blog-index-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
let index: typeof import("../src/lib/blog-index");
let links: typeof import("../src/lib/internal-links");
let dbMod: typeof import("../src/lib/db");

before(async () => {
  index = await import("../src/lib/blog-index");
  links = await import("../src/lib/internal-links");
  dbMod = await import("../src/lib/db");
});
beforeEach(() => {
  dbMod.db().exec("DELETE FROM blog_posts; DELETE FROM topics;");
});
after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const SITEMAP = `<?xml version="1.0"?><urlset>
  <url><loc>https://example.tistory.com</loc></url>
  <url><loc>https://example.tistory.com/category/AI%20%26%20LLM</loc></url>
  <url><loc>https://example.tistory.com/488</loc></url>
  <url><loc>https://example.tistory.com/42</loc></url>
  <url><loc>https://example.tistory.com/7</loc></url>
  <url><loc>https://other.tistory.com/9</loc></url>
</urlset>`;

function postHtml(title: string, category: string, body: string, tags: string[] = []): string {
  return `<html><head><title>${title} :: Blog</title>
<meta property="og:title" content="${title}"/>
<meta property="article:published_time" content="2026-08-04T10:00:00+09:00"/></head>
<body><div class="category">${category}</div>
<div class="contents_style"><p>${body}</p><script>var x = "${"스".repeat(500)}";</script></div>
<div class="container_postbtn"></div>${tags.map((tag) => `<a rel="tag">${tag}</a>`).join("")}</body></html>`;
}

const PAGES: Record<string, string> = {
  "https://example.tistory.com/sitemap.xml": SITEMAP,
  "https://example.tistory.com/488": postHtml(
    "ChatGPT &quot;제 쪽 오류로 이미지를 생성할 수 없었습니다&quot; 원인 5가지",
    "AI &amp; LLM/ChatGPT &amp; OpenAI",
    "가".repeat(2000),
    ["ChatGPT", "이미지생성오류"]
  ),
  "https://example.tistory.com/42": postHtml("우분투 프로그램 자동실행", "개발 &amp; 기술/DevOps&middot;인프라", "짧은 옛 글"),
  "https://example.tistory.com/7": postHtml("청량리 노포 맛집", "일상/맛집", "나".repeat(3000)),
};

function fakeFetch(pages: Record<string, string>) {
  const calls: string[] = [];
  const impl = async (url: string) => {
    calls.push(url);
    const body = pages[url];
    return new Response(body ?? "", { status: body === undefined ? 404 : 200 });
  };
  return { impl, calls };
}

describe("blog index", () => {
  it("keeps only this blog's post URLs from the sitemap", () => {
    assert.deepEqual(
      index.parseSitemapPostUrls(SITEMAP, "https://example.tistory.com").sort(),
      ["https://example.tistory.com/42", "https://example.tistory.com/488", "https://example.tistory.com/7"]
    );
  });

  it("maps the blog's category spelling onto CATEGORY_OPTIONS and measures body text only", () => {
    const parsed = index.parseBlogPostHtml(PAGES["https://example.tistory.com/488"])!;
    assert.equal(parsed.title, 'ChatGPT "제 쪽 오류로 이미지를 생성할 수 없었습니다" 원인 5가지');
    assert.equal(parsed.category, "AI & LLM/ChatGPT · OpenAI");
    assert.deepEqual(parsed.tags, ["ChatGPT", "이미지생성오류"]);
    assert.equal(parsed.bodyChars, 2000);
    assert.equal(index.parseBlogPostHtml(PAGES["https://example.tistory.com/42"])!.category, "개발 & 기술/DevOps · 인프라");
    assert.equal(index.normalizeBlogCategory("IT 트렌드 & 뉴스/컨퍼런스 및 행사"), "IT 트렌드 & 뉴스/컨퍼런스 · 행사");
  });

  it("syncs new posts, removes posts gone from the sitemap, and lists tech posts", async () => {
    dbMod.db().prepare("INSERT INTO blog_posts (url, title, category) VALUES (?, ?, ?)")
      .run("https://example.tistory.com/157", "비공개로 바뀐 글", "개발 & 기술/기타 언어");
    const { impl, calls } = fakeFetch(PAGES);
    const result = await index.syncBlogIndex({ fetchImpl: impl, concurrency: 1 });
    assert.deepEqual(result, { sitemapUrls: 3, fetched: 3, failed: 0, removed: 1 });
    // 최신 글부터 받는다.
    assert.deepEqual(calls.slice(1), [
      "https://example.tistory.com/488",
      "https://example.tistory.com/42",
      "https://example.tistory.com/7",
    ]);
    assert.deepEqual(index.listBlogIndex({ techOnly: true }).map((row) => row.url), [
      "https://example.tistory.com/488",
      "https://example.tistory.com/42",
    ]);

    // 이미 아는 글은 다시 받지 않는다.
    const again = fakeFetch(PAGES);
    await index.syncBlogIndex({ fetchImpl: again.impl });
    assert.deepEqual(again.calls, ["https://example.tistory.com/sitemap.xml"]);
  });

  it("leaves the index untouched when the sitemap is empty", async () => {
    dbMod.db().prepare("INSERT INTO blog_posts (url, title, category) VALUES (?, ?, ?)")
      .run("https://example.tistory.com/488", "기존 글", "AI & LLM/ChatGPT · OpenAI");
    const { impl } = fakeFetch({ "https://example.tistory.com/sitemap.xml": "<urlset></urlset>" });
    await assert.rejects(index.syncBlogIndex({ fetchImpl: impl }), /no post URLs/);
    assert.equal(index.listBlogIndex().length, 1);
  });

  it("offers indexed tech posts as internal link sources but skips thin legacy posts", async () => {
    const { impl } = fakeFetch(PAGES);
    await index.syncBlogIndex({ fetchImpl: impl });
    const urls = links.publishedLinkSources().map((row) => row.tistory_url);
    assert.deepEqual(urls, ["https://example.tistory.com/488"]);
    const candidates = links.linkCandidatesForTopic({
      title: "ChatGPT 이미지 생성 오류가 반복될 때",
      keyword: "chatgpt 이미지 생성 오류",
      category: "AI & LLM/ChatGPT · OpenAI",
    });
    assert.equal(candidates[0]?.url, "https://example.tistory.com/488");
  });
});
