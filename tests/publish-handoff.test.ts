import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-handoff-"));
process.env.TISTORY_DATA_DIR = tmpDir;
// 라우트가 에디터 주소를 만들 때 blogUrl()을 부른다 — 미설정이면 throw한다(하드코딩 기본값 없음).
process.env.TISTORY_BLOG_URL = "https://example.tistory.com";

let dbMod: typeof import("../src/lib/db");
let handoff: typeof import("../src/lib/publish-handoff");
let batchMod: typeof import("../src/lib/publish-batch");
let listRoute: typeof import("../src/app/api/publish/handoffs/route");
let itemRoute: typeof import("../src/app/api/publish/handoffs/[itemId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  handoff = await import("../src/lib/publish-handoff");
  batchMod = await import("../src/lib/publish-batch");
  listRoute = await import("../src/app/api/publish/handoffs/route");
  itemRoute = await import("../src/app/api/publish/handoffs/[itemId]/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM content_experiments; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("draft handoff to a human publisher", () => {
  it("records the human publish, creating the post fence and scheduling the topic", () => {
    const fixture = insertAwaitingHandoff();
    const result = handoff.completePublishHandoff(fixture.itemId, {
      outcome: "published",
      scheduledAt: "2026-07-15T10:30:00+09:00",
      url: "https://example.tistory.com/901",
      note: "임시저장함에서 직접 발행",
    });
    assert.equal(result.outcome, "published");
    assert.equal(result.scheduledAt, "2026-07-15T01:30:00.000Z");
    assert.ok(result.postId);

    const item = itemRow(fixture.itemId);
    assert.equal(item.status, "scheduled");
    assert.ok(item.handoff_at);
    assert.equal(item.post_id, result.postId);
    assert.equal(item.tistory_url, "https://example.tistory.com/901");
    assert.equal(item.scheduled_at, "2026-07-15T01:30:00.000Z");
    assert.match(item.step ?? "", /사람이 발행 완료/);

    const post = postRow(result.postId!);
    assert.equal(post.scheduled_at, "2026-07-15T01:30:00.000Z");
    assert.equal(post.published_at, null);
    assert.equal(post.scheduled_verified, 1);
    assert.equal(post.schedule_verification_detail, "manual draft handoff: 임시저장함에서 직접 발행");

    assert.equal(topicStatus(fixture.topicId), "scheduled");
    assert.equal(
      (dbMod.db().prepare("SELECT has_post_history AS h FROM topics WHERE id = ?").get(fixture.topicId) as { h: number }).h,
      1
    );
    // 인계가 끝나면 대기열에서 사라진다.
    assert.equal(batchMod.listPublishHandoffs().length, 0);
  });

  it("falls back to the planned time and allows an empty url", () => {
    const fixture = insertAwaitingHandoff();
    const result = handoff.completePublishHandoff(fixture.itemId, { outcome: "published" });
    assert.equal(result.scheduledAt, fixture.scheduledAt);
    assert.equal(postRow(result.postId!).tistory_url, null);
    assert.equal(postRow(result.postId!).schedule_verification_detail, "manual draft handoff");
  });

  it("returns a discarded draft to the ready pool without creating a post", () => {
    const fixture = insertAwaitingHandoff();
    const result = handoff.completePublishHandoff(fixture.itemId, { outcome: "discarded", note: "품질 미달" });
    assert.equal(result.postId, null);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS c FROM posts").get() as { c: number }).c, 0);
    assert.equal(topicStatus(fixture.topicId), "ready");
    assert.match(itemRow(fixture.itemId).step ?? "", /폐기/);
    assert.equal(
      (dbMod.db().prepare("SELECT tistory_draft_sequence AS s FROM drafts WHERE id = ?").get(fixture.draftId) as { s: number | null }).s,
      null
    );
    assert.equal(batchMod.listPublishHandoffs().length, 0);
  });

  it("rejects a repeated handoff, a publish-mode item, and an unparsable time", () => {
    const fixture = insertAwaitingHandoff();
    handoff.completePublishHandoff(fixture.itemId, { outcome: "published" });
    assert.throws(
      () => handoff.completePublishHandoff(fixture.itemId, { outcome: "published" }),
      /이미 인계 처리된/
    );

    const auto = insertAwaitingHandoff({ mode: "publish" });
    assert.throws(
      () => handoff.completePublishHandoff(auto.itemId, { outcome: "published" }),
      /임시저장 모드 항목이 아닙니다/
    );

    const bad = insertAwaitingHandoff();
    assert.throws(
      () => handoff.completePublishHandoff(bad.itemId, { outcome: "published", scheduledAt: "언젠가" }),
      /예약 시각을 해석할 수 없습니다/
    );
    assert.throws(
      () => handoff.completePublishHandoff(bad.itemId, { outcome: "published", url: "file:///tmp/x" }),
      /http 또는 https/
    );
    // 실패한 시도는 아무것도 남기지 않는다.
    assert.equal(itemRow(bad.itemId).handoff_at, null);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS c FROM posts").get() as { c: number }).c, 1);
  });

  it("rejects an unknown item and a not-yet-saved item", () => {
    assert.throws(() => handoff.completePublishHandoff(9999, { outcome: "published" }), /찾을 수 없습니다/);
    const pending = insertAwaitingHandoff({ status: "pending" });
    assert.throws(
      () => handoff.completePublishHandoff(pending.itemId, { outcome: "published" }),
      /임시저장 완료 상태가 아닙니다/
    );
  });

  it("cannot bypass unknown draft-save recovery through ordinary handoff", () => {
    const fixture = insertAwaitingHandoff({ status: "uncertain" });
    for (const outcome of ["published", "discarded"] as const) {
      assert.throws(() => handoff.completePublishHandoff(fixture.itemId, { outcome }), /임시저장 완료 상태가 아닙니다/);
    }
    assert.equal(itemRow(fixture.itemId).handoff_at, null);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS c FROM posts").get() as { c: number }).c, 0);
  });

  it("serves the queue and validates the route contract", async () => {
    const fixture = insertAwaitingHandoff();
    const list = await listRoute.GET();
    const listBody = await list.json() as {
      total: number; items: Array<{ itemId: number; tags: string[]; plannedAt: string }>;
      editorUrl: string; draftBoxLimit: number;
    };
    assert.equal(listBody.total, 1);
    assert.equal(listBody.items[0].itemId, fixture.itemId);
    assert.deepEqual(listBody.items[0].tags, ["태그A", "태그B"]);
    assert.match(listBody.editorUrl, /\/manage\/newpost\/$/);
    assert.equal(listBody.draftBoxLimit, batchMod.TISTORY_DRAFT_BOX_LIMIT);

    assert.equal((await put("nope", { outcome: "published" })).status, 400);
    assert.equal((await put(String(fixture.itemId), { outcome: "maybe" })).status, 400);
    assert.equal((await put(String(fixture.itemId), { outcome: "published", extra: 1 })).status, 400);
    assert.equal((await put(String(fixture.itemId), { outcome: "published", note: 5 })).status, 400);
    assert.equal((await put("9999", { outcome: "published" })).status, 404);

    const ok = await put(String(fixture.itemId), { outcome: "published", scheduledAt: null, url: null, note: null });
    assert.equal(ok.status, 200);
    const okBody = await ok.json() as { outcome: string; total: number; items: unknown[] };
    assert.equal(okBody.outcome, "published");
    assert.equal(okBody.total, 0);
    assert.equal(okBody.items.length, 0);
    assert.equal((await put(String(fixture.itemId), { outcome: "published" })).status, 409);
  });
});

// 임시저장까지 끝나고 사람의 발행을 기다리는 상태:
// mode='draft' + status='scheduled' + handoff_at IS NULL, posts 행 없음, topic은 ready.
function insertAwaitingHandoff(options: { mode?: string; status?: string } = {}) {
  const conn = dbMod.db();
  const suffix = `${Date.now()}-${Math.random()}`;
  const scheduledAt = "2026-07-15T09:00:00.000Z";
  const topic = conn.prepare(
    "INSERT INTO topics (title, category, status) VALUES (?, 'AI', 'ready')"
  ).run(`topic-${suffix}`);
  const draft = conn.prepare(
    "INSERT INTO drafts (topic_id, title, tistory_draft_sequence) VALUES (?, ?, 42)"
  ).run(topic.lastInsertRowid, `draft-${suffix}`);
  const job = conn.prepare(
    "INSERT INTO jobs (type, status, queue_version, available_at_ms) VALUES ('publish.run', 'succeeded', 1, 0)"
  ).run();
  const item = conn.prepare(
    `INSERT INTO publish_job_items
       (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload,
        status, step, progress, mode, finished_at)
     VALUES (?, 0, ?, ?, ?, 'AI', ?, ?, ?, '임시저장 완료(#42) — 발행 대기', 100, ?, datetime('now'))`
  ).run(
    job.lastInsertRowid,
    draft.lastInsertRowid,
    topic.lastInsertRowid,
    `draft-${suffix}`,
    scheduledAt,
    JSON.stringify({ tags: ["태그A", "태그B"] }),
    options.status ?? "scheduled",
    options.mode ?? "draft"
  );
  return {
    topicId: Number(topic.lastInsertRowid),
    draftId: Number(draft.lastInsertRowid),
    jobId: Number(job.lastInsertRowid),
    itemId: Number(item.lastInsertRowid),
    scheduledAt,
  };
}

function itemRow(id: number) {
  return dbMod.db().prepare(
    "SELECT status, step, post_id, tistory_url, scheduled_at, mode, handoff_at FROM publish_job_items WHERE id = ?"
  ).get(id) as {
    status: string; step: string | null; post_id: number | null; tistory_url: string | null;
    scheduled_at: string; mode: string; handoff_at: string | null;
  };
}

function postRow(id: number) {
  return dbMod.db().prepare(
    "SELECT tistory_url, scheduled_at, published_at, scheduled_verified, schedule_verification_detail FROM posts WHERE id = ?"
  ).get(id) as {
    tistory_url: string | null; scheduled_at: string | null; published_at: string | null;
    scheduled_verified: number; schedule_verification_detail: string | null;
  };
}

function topicStatus(id: number): string {
  return (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status;
}

function put(itemId: string, body: unknown) {
  return itemRoute.PUT(new Request(`http://localhost/api/publish/handoffs/${itemId}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ itemId }) });
}
