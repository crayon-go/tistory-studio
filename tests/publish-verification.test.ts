import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, it, mock } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-public-proof-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BLOG_URL = "https://blog.example.test";
delete process.env.NAVER_INDEXNOW_KEY;

let dbMod: typeof import("../src/lib/db");
let verify: typeof import("../src/lib/publish-verification").markVerifiedPublished;
let feed = "<rss><channel/></rss>";
let article: (url: string) => Response = () => new Response("missing", { status: 404 });

before(async () => {
  dbMod = await import("../src/lib/db");
  verify = (await import("../src/lib/publish-verification")).markVerifiedPublished;
});
beforeEach(() => {
  mock.restoreAll();
  dbMod.db().exec("DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM topics; DELETE FROM settings;");
  feed = "<rss><channel/></rss>";
  article = () => new Response("missing", { status: 404 });
  mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    assert.ok(url.startsWith("https://blog.example.test/"), `unexpected request: ${url}`);
    return url.endsWith("/rss") ? response(feed, url) : article(url);
  });
});
after(() => {
  mock.restoreAll();
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it("verifies a blog post without Google indexing even when legacy key settings remain", async () => {
  const oldFile = process.env.GOOGLE_INDEXING_KEY_FILE;
  const oldJson = process.env.GOOGLE_INDEXING_KEY_JSON;
  process.env.GOOGLE_INDEXING_KEY_FILE = path.join(tmpDir, "unused-indexing-key.json");
  process.env.GOOGLE_INDEXING_KEY_JSON = JSON.stringify({ client_email: "unused@example.test", private_key: "unused" });
  try {
    seed("ordinary blog post", null);
    feed = rss("ordinary blog post", "https://blog.example.test/1");
    const result = await verify(dbMod.db());
    assert.equal(result.verified, 1);
    assert.equal(result.urlsBackfilled, 1);
    assert.equal("indexRequested" in result, false);
    assert.equal(result.naverIndexRequested, 0);
  } finally {
    if (oldFile === undefined) delete process.env.GOOGLE_INDEXING_KEY_FILE;
    else process.env.GOOGLE_INDEXING_KEY_FILE = oldFile;
    if (oldJson === undefined) delete process.env.GOOGLE_INDEXING_KEY_JSON;
    else process.env.GOOGLE_INDEXING_KEY_JSON = oldJson;
  }
});

it("visits later successes beyond the limit despite persistent older misses, then backs off", async () => {
  for (let n = 1; n <= 5; n++) seed(`missing ${n}`, `https://blog.example.test/${n}`);
  const good = seed("later success", "https://blog.example.test/6");
  article = (url) => url.endsWith("/6") ? publicArticle(url, "later success") : response("missing", url, 404);
  assert.equal((await verify(dbMod.db(), 2)).verified, 0);
  // Fairness survives reopening the connection (no process-local cursor).
  dbMod.closeDb();
  assert.equal((await verify(dbMod.db(), 2)).verified, 0);
  assert.equal((await verify(dbMod.db(), 2)).verified, 1);
  assert.equal((await verify(dbMod.db(), 2)).checked, 0);
  assert.equal(topicStatus(good.topicId), "published");
  assert.equal((dbMod.db().prepare("SELECT COUNT(*) n FROM strategy_measurements").get() as { n: number }).n, 3);
  dbMod.db().prepare("UPDATE settings SET value = '0' WHERE key LIKE 'publish.verify:%'").run();
  assert.equal((await verify(dbMod.db(), 2)).checked, 2);
});

it("does not treat RSS description text or another item's title substring as proof", async () => {
  seed("wanted article", null);
  feed = `<rss><channel><title>wanted article</title><item><title>other wanted article</title>
    <link>https://blog.example.test/3</link><description><![CDATA[wanted article
    <item><title>wanted article</title><link>https://blog.example.test/9</link></item>]]></description></item></channel></rss>`;
  assert.equal((await verify(dbMod.db())).verified, 0);
});

it("requires RSS title and URL to identify the same article", async () => {
  seed("wanted article", "https://blog.example.test/1");
  feed = rss("wanted article", "https://blog.example.test/2");
  assert.equal((await verify(dbMod.db())).verified, 0);
});

for (const source of ["rss", "url"]) {
  for (const [wanted, wrong] of [["C++ guide", "C# guide"], ["A B", "AB"], ["Case", "case"]]) {
    it(`preserves punctuation, word boundaries and case in ${source} proof: ${wanted} != ${wrong}`, async () => {
      const row = seed(wanted, source === "url" ? "https://blog.example.test/1" : null);
      if (source === "rss") feed = rss(wrong, "https://blog.example.test/1");
      else article = (url) => publicArticle(url, wrong);
      assert.equal((await verify(dbMod.db())).verified, 0);
      assert.equal(topicStatus(row.topicId), "scheduled");
    });
  }
}

it("decodes entities and collapses whitespace without removing title characters", async () => {
  seed("C++ & C# guide", null);
  feed = rss(" C&#43;&#43; &amp; C&#x23;\n  guide ", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db())).verified, 1);
});

it("matches Tistory's double-escaped RSS titles", async () => {
  seed('"정책 위반" 왜 뜨나 — 메일·리다이렉트 점검', null);
  feed = rss("&amp;quot;정책 위반&amp;quot; 왜 뜨나 &amp;mdash; 메일&amp;middot;리다이렉트 점검", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db())).verified, 1);
});

it("publishes handed-off posts that went live before the planned time, recording the RSS publish time", async () => {
  const row = seed("early handoff", null);
  dbMod.db().prepare("UPDATE posts SET scheduled_at = datetime('now', '+2 days') WHERE id = ?").run(row.postId);
  feed = `<rss><channel><item><title>early handoff</title><link>https://blog.example.test/7</link>
    <pubDate>Sat, 26 Sep 2026 06:34:47 +0900</pubDate></item></channel></rss>`;
  assert.equal((await verify(dbMod.db())).verified, 1);
  assert.equal(topicStatus(row.topicId), "published");
  assert.deepEqual(dbMod.db().prepare("SELECT published_at FROM posts WHERE id = ?").get(row.postId),
    { published_at: "2026-09-25 21:34:47" });
});

it("keeps future posts scheduled until they are publicly visible", async () => {
  const row = seed("not yet live", null);
  dbMod.db().prepare("UPDATE posts SET scheduled_at = datetime('now', '+2 days') WHERE id = ?").run(row.postId);
  assert.equal((await verify(dbMod.db())).verified, 0);
  assert.equal(topicStatus(row.topicId), "scheduled");
});

it("rejects duplicate local title candidates even beyond the verification limit", async () => {
  const first = seed("same title", null);
  const second = seed("same  title", null);
  feed = rss("same title", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db(), 1)).verified, 0);
  assert.equal((await verify(dbMod.db(), 1)).verified, 0);
  assert.equal(topicStatus(first.topicId), "scheduled");
  assert.equal(topicStatus(second.topicId), "scheduled");
});

it("rejects public URLs already owned by another local post regardless of title", async () => {
  const owner = seed("previous title", "https://blog.example.test/1");
  dbMod.db().prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(owner.topicId);
  const candidate = seed("new title", "https://blog.example.test/1/?alias=1");
  article = (url) => publicArticle(url, "new title");
  feed = rss("new title", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db())).verified, 0);
  assert.equal(topicStatus(candidate.topicId), "scheduled");
});

it("does not assign one public URL to conflicting RSS titles", async () => {
  seed("candidate", null);
  feed = rss("candidate", "https://blog.example.test/1") + rss("different", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db())).verified, 0);
});

it("permits duplicate titles when distinct known URLs establish ownership", async () => {
  seed("same title", "https://blog.example.test/1");
  seed("same title", "https://blog.example.test/2");
  feed = rss("same title", "https://blog.example.test/1") + rss("same title", "https://blog.example.test/2");
  assert.equal((await verify(dbMod.db())).verified, 2);
});

it("does not backfill ambiguous published titles", async () => {
  seed("same title", null);
  seed("same title", null);
  dbMod.db().exec("UPDATE topics SET status = 'published'; UPDATE posts SET published_at = datetime('now');");
  feed = rss("same title", "https://blog.example.test/1");
  assert.equal((await verify(dbMod.db())).urlsBackfilled, 0);
});

it("backfills the configured custom host using decoded RSS title/link pairs", async () => {
  const row = seed("A & B", null);
  feed = rss("<![CDATA[A & B]]>", "https://blog.example.test/123");
  const result = await verify(dbMod.db());
  assert.equal(result.verified, 1);
  assert.equal(result.urlsBackfilled, 1);
  assert.deepEqual(dbMod.db().prepare("SELECT tistory_url FROM posts WHERE id = ?").get(row.postId),
    { tistory_url: "https://blog.example.test/123" });
});

it("does not backfill ambiguous RSS titles or foreign hosts", async () => {
  seed("same title", null);
  feed = rss("same title", "https://blog.example.test/1") + rss("same title", "https://blog.example.test/2");
  assert.equal((await verify(dbMod.db())).verified, 0);
  dbMod.db().exec("DELETE FROM settings");
  feed = rss("same title", "https://other.tistory.com/1");
  assert.equal((await verify(dbMod.db())).verified, 0);
});

it("backfills already-published custom-host articles without creating another publication", async () => {
  const row = seed("A & B", null);
  dbMod.db().prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(row.topicId);
  dbMod.db().prepare("UPDATE posts SET published_at = '2026-01-01' WHERE id = ?").run(row.postId);
  feed = rss("A &amp; B", "https://blog.example.test/12");
  const result = await verify(dbMod.db());
  assert.equal(result.checked, 0);
  assert.equal(result.verified, 0);
  assert.equal(result.urlsBackfilled, 1);
  assert.deepEqual(dbMod.db().prepare("SELECT tistory_url, published_at FROM posts WHERE id = ?").get(row.postId),
    { tistory_url: "https://blog.example.test/12", published_at: "2026-01-01" });
});

it("rejects login HTTP 200, login redirects, and a different public article", async () => {
  for (const kind of ["login200", "redirect", "wrong-article"]) {
    const row = seed(kind, `https://blog.example.test/${kind === "login200" ? 1 : kind === "redirect" ? 2 : 3}`);
    article = (url) => kind === "login200" ? response('<form action="/auth/login">Login</form>', url)
      : kind === "redirect" ? publicArticle("https://www.tistory.com/auth/login", kind)
      : publicArticle(url, "a different title");
    assert.equal((await verify(dbMod.db())).verified, 0, kind);
    assert.equal(topicStatus(row.topicId), "scheduled");
  }
});

it("leaves uncertain and unhanded effects to dedicated resolution even with positive proof", async () => {
  for (const status of ["uncertain", "submitting", "scheduled"]) {
    const row = seed(status, null);
    const jobId = dbMod.db().prepare("INSERT INTO jobs (type, status) VALUES ('publish.run', 'failed')").run().lastInsertRowid;
    dbMod.db().prepare(`INSERT INTO publish_job_items
      (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status, post_id, mode)
      VALUES (?, 0, ?, ?, ?, 'AI', datetime('now', '-1 day'), '{}', ?, ?, ?)`)
      .run(jobId, row.draftId, row.topicId, status, status, row.postId, status === "scheduled" ? "draft" : "publish");
    feed += rss(status, "https://blog.example.test/1");
  }
  const result = await verify(dbMod.db());
  assert.equal(result.checked, 0);
  assert.equal(result.verified, 0);
  assert.equal(result.urlsBackfilled, 0);
  assert.equal(result.remaining, 0);
});

it("does not publish a row cancelled while public proof is being fetched", async () => {
  const row = seed("race", "https://blog.example.test/1");
  article = (url) => {
    dbMod.db().prepare("UPDATE posts SET cancelled_at = datetime('now') WHERE id = ?").run(row.postId);
    return publicArticle(url, "race");
  };
  assert.equal((await verify(dbMod.db())).verified, 0);
  assert.equal(topicStatus(row.topicId), "scheduled");
});

it("does not apply proof to an article identity changed during the request", async () => {
  const row = seed("original", "https://blog.example.test/1");
  article = (url) => {
    dbMod.db().prepare("UPDATE posts SET tistory_url = 'https://blog.example.test/2' WHERE id = ?").run(row.postId);
    return publicArticle(url, "original");
  };
  assert.equal((await verify(dbMod.db())).verified, 0);
  assert.equal(topicStatus(row.topicId), "scheduled");
});

it("rechecks article ownership after network I/O", async () => {
  const row = seed("candidate", "https://blog.example.test/1");
  article = (url) => {
    seed("another owner", url);
    return publicArticle(url, "candidate");
  };
  assert.equal((await verify(dbMod.db())).verified, 0);
  assert.equal(topicStatus(row.topicId), "scheduled");
});

it("rolls back public state when measurement persistence fails", async () => {
  const row = seed("atomic", null);
  feed = rss("atomic", "https://blog.example.test/1");
  dbMod.db().exec("CREATE TEMP TRIGGER reject_measure BEFORE INSERT ON strategy_measurements BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
  try {
    await assert.rejects(() => verify(dbMod.db()), /test failure/);
    assert.equal(topicStatus(row.topicId), "scheduled");
    assert.deepEqual(dbMod.db().prepare("SELECT published_at, tistory_url FROM posts WHERE id = ?").get(row.postId),
      { published_at: null, tistory_url: null });
  } finally { dbMod.db().exec("DROP TRIGGER reject_measure"); }
});

function seed(title: string, url: string | null) {
  const conn = dbMod.db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES (?, 'AI', 'scheduled')").run(title).lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, ?)").run(topicId, title).lastInsertRowid);
  const postId = Number(conn.prepare("INSERT INTO posts (draft_id, tistory_url, scheduled_at, published_at) VALUES (?, ?, datetime('now', '-1 day'), NULL)").run(draftId, url).lastInsertRowid);
  return { topicId, draftId, postId };
}
function topicStatus(id: number) {
  return (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status;
}
function rss(title: string, link: string) {
  return `<rss><channel><item><title>${title}</title><link>${link}</link></item></channel></rss>`;
}
function response(body: string, url: string, status = 200) {
  return Object.defineProperty(new Response(body, { status }), "url", { value: url });
}
function publicArticle(url: string, title: string) {
  return response(`<meta property="og:type" content="article"><meta content="${title}" property="og:title"><meta property="og:url" content="${url}">`, url);
}
