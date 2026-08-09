import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-resolution-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let resolution: typeof import("../src/lib/publish-resolution");
let batchMod: typeof import("../src/lib/publish-batch");
let route: typeof import("../src/app/api/publish/items/[itemId]/resolution/route");
let unscheduleRoute: typeof import("../src/app/api/publish/unschedule/[draftId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  resolution = await import("../src/lib/publish-resolution");
  batchMod = await import("../src/lib/publish-batch");
  route = await import("../src/app/api/publish/items/[itemId]/resolution/route");
  unscheduleRoute = await import("../src/app/api/publish/unschedule/[draftId]/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM content_experiments; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("uncertain publish resolution", () => {
  it("confirms a schedule while retaining the active post fence and audit history", () => {
    const fixture = insertUncertain();
    const result = resolution.resolvePublishItem(fixture.itemId, {
      outcome: "confirmed_scheduled",
      note: "관리자 예약 목록에서 시간 확인",
      url: "https://example.tistory.com/321",
    });
    assert.equal(result.alreadyResolved, false);
    const item = itemRow(fixture.itemId);
    assert.equal(item.status, "scheduled");
    assert.equal(item.resolution_outcome, "confirmed_scheduled");
    assert.equal(item.resolved_by, "local-operator");
    assert.match(item.error, /connection lost/);
    const post = postRow(fixture.postId);
    assert.equal(post.cancelled_at, null);
    assert.equal(post.scheduled_verified, 1);
    assert.equal(post.tistory_url, "https://example.tistory.com/321");
    assert.equal(topicStatus(fixture.topicId), "scheduled");
    assert.throws(() => dbMod.db().prepare("INSERT INTO posts (draft_id, published_at) VALUES (?, NULL)").run(fixture.draftId));
    const batch = batchMod.getPublishBatch(fixture.jobId);
    assert.equal(batch?.unresolved, 0);
    assert.equal(batch?.resolvedScheduled, 1);
    assert.equal(batch?.status, "failed");
  });

  it("confirms absence, cancels the intent, and releases the draft for a replacement", () => {
    const fixture = insertUncertain();
    resolution.resolvePublishItem(fixture.itemId, {
      outcome: "confirmed_absent",
      note: "예약 및 임시저장 목록에서 미등록 확인",
    });
    assert.equal(itemRow(fixture.itemId).status, "cancelled");
    assert.equal(itemRow(fixture.itemId).resolution_outcome, "confirmed_absent");
    assert.ok(postRow(fixture.postId).cancelled_at);
    assert.equal(topicStatus(fixture.topicId), "ready");
    assert.equal((dbMod.db().prepare("SELECT has_post_history FROM topics WHERE id = ?").get(fixture.topicId) as { has_post_history: number }).has_post_history, 1);
    assert.doesNotThrow(() => dbMod.db().prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)").run(fixture.draftId, "2026-07-13T09:00:00.000Z"));
    const batch = batchMod.getPublishBatch(fixture.jobId);
    assert.equal(batch?.unresolved, 0);
    assert.equal(batch?.resolvedAbsent, 1);
  });

  it("is idempotent for the same result and rejects a conflicting result", () => {
    const fixture = insertUncertain();
    resolution.resolvePublishItem(fixture.itemId, { outcome: "confirmed_scheduled", note: "첫 확인" });
    const resolvedAt = itemRow(fixture.itemId).resolved_at;
    const repeated = resolution.resolvePublishItem(fixture.itemId, { outcome: "confirmed_scheduled", note: "재전송" });
    assert.equal(repeated.alreadyResolved, true);
    assert.equal(itemRow(fixture.itemId).resolved_at, resolvedAt);
    assert.throws(
      () => resolution.resolvePublishItem(fixture.itemId, { outcome: "confirmed_absent", note: "충돌" }),
      /반대 결과/
    );
  });

  it("rejects nonterminal jobs and mismatched post intent without partial changes", () => {
    const running = insertUncertain({ jobStatus: "running" });
    assert.throws(
      () => resolution.resolvePublishItem(running.itemId, { outcome: "confirmed_absent", note: "확인" }),
      /아직 종료되지/
    );
    dbMod.db().prepare("UPDATE jobs SET status = 'failed' WHERE id = ?").run(running.jobId);
    dbMod.db().prepare("UPDATE posts SET scheduled_at = '2026-08-01T00:00:00.000Z' WHERE id = ?").run(running.postId);
    assert.throws(
      () => resolution.resolvePublishItem(running.itemId, { outcome: "confirmed_absent", note: "확인" }),
      /일치하지/
    );
    assert.equal(itemRow(running.itemId).status, "uncertain");
    assert.equal(postRow(running.postId).cancelled_at, null);
    assert.equal(topicStatus(running.topicId), "scheduled");
  });

  it("rejects stale item, topic, and published-post states", () => {
    const staleItem = insertUncertain();
    dbMod.db().prepare("UPDATE publish_job_items SET status = 'failed' WHERE id = ?").run(staleItem.itemId);
    assert.throws(
      () => resolution.resolvePublishItem(staleItem.itemId, { outcome: "confirmed_absent", note: "확인" }),
      /확인 필요 상태가 아닙니다/
    );

    const staleTopic = insertUncertain();
    dbMod.db().prepare("UPDATE topics SET status = 'ready' WHERE id = ?").run(staleTopic.topicId);
    assert.throws(
      () => resolution.resolvePublishItem(staleTopic.itemId, { outcome: "confirmed_absent", note: "확인" }),
      /일치하지/
    );

    const published = insertUncertain();
    dbMod.db().prepare("UPDATE posts SET published_at = datetime('now') WHERE id = ?").run(published.postId);
    assert.throws(
      () => resolution.resolvePublishItem(published.itemId, { outcome: "confirmed_scheduled", note: "확인" }),
      /일치하지/
    );
  });

  it("hydrates the newest unresolved failed batch when no batch is running", () => {
    const older = insertUncertain();
    const newer = insertUncertain();
    assert.equal(batchMod.getActivePublishBatch()?.id, newer.jobId);
    resolution.resolvePublishItem(newer.itemId, { outcome: "confirmed_scheduled", note: "확인" });
    assert.equal(batchMod.getActivePublishBatch()?.id, older.jobId);
    resolution.resolvePublishItem(older.itemId, { outcome: "confirmed_absent", note: "확인" });
    assert.equal(batchMod.getActivePublishBatch(), null);
  });

  it("serves PUT validation/idempotency and blocks ordinary unschedule", async () => {
    const fixture = insertUncertain();
    const unschedule = await unscheduleRoute.POST(new Request("http://localhost", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ remoteDeletionConfirmed: true, note: "삭제 확인" }),
    }), { params: Promise.resolve({ draftId: String(fixture.draftId) }) });
    assert.equal(unschedule.status, 409);

    assert.equal((await put(fixture.itemId, { outcome: "confirmed_scheduled", note: "", url: null })).status, 400);
    assert.equal((await put(fixture.itemId, { outcome: "confirmed_scheduled", note: "확인", url: "file:///tmp/x" })).status, 400);
    const resolved = await put(fixture.itemId, {
      outcome: "confirmed_scheduled",
      note: "관리자에서 확인",
      url: "https://example.tistory.com/555",
    });
    assert.equal(resolved.status, 200);
    const body = await resolved.json() as { alreadyResolved: boolean; batch: { resolvedScheduled: number } };
    assert.equal(body.alreadyResolved, false);
    assert.equal(body.batch.resolvedScheduled, 1);
    assert.equal((await put(fixture.itemId, { outcome: "confirmed_scheduled", note: "재전송" })).status, 200);
    assert.equal((await put(fixture.itemId, { outcome: "confirmed_absent", note: "충돌" })).status, 409);
  });

  it("strictly validates resolution paths and request fields", async () => {
    const invalidPath = await putRaw("nope", { outcome: "confirmed_scheduled", note: "확인" });
    assert.equal(invalidPath.status, 400);
    assert.equal((await invalidPath.json() as { error: string }).error, "invalid_item_id");
    const fixture = insertUncertain();
    const unknown = await putRaw(String(fixture.itemId), {
      outcome: "confirmed_scheduled",
      note: "확인",
      extra: true,
    });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json() as { error: string }).error, "unknown_field");
    const coerced = await putRaw(String(fixture.itemId), {
      outcome: "confirmed_scheduled",
      note: 123,
    });
    assert.equal(coerced.status, 400);
    assert.equal((await coerced.json() as { error: string }).error, "invalid_note");
  });
});

function insertUncertain(options: { jobStatus?: string } = {}) {
  const conn = dbMod.db();
  const suffix = `${Date.now()}-${Math.random()}`;
  const topic = conn.prepare(
    "INSERT INTO topics (title, category, status, has_post_history) VALUES (?, 'AI', 'scheduled', 1)"
  ).run(`topic-${suffix}`);
  const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, ?)").run(topic.lastInsertRowid, `draft-${suffix}`);
  const job = conn.prepare(
    "INSERT INTO jobs (type, status, queue_version, available_at_ms) VALUES ('publish.run', ?, 1, 0)"
  ).run(options.jobStatus ?? "failed");
  const scheduledAt = "2026-07-12T09:00:00.000Z";
  const post = conn.prepare(
    "INSERT INTO posts (draft_id, scheduled_at, published_at, scheduled_verified, schedule_verification_detail) VALUES (?, ?, NULL, 0, 'uncertain')"
  ).run(draft.lastInsertRowid, scheduledAt);
  const item = conn.prepare(
    `INSERT INTO publish_job_items
     (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload,
      status, progress, post_id, error, finished_at)
     VALUES (?, 0, ?, ?, ?, 'AI', ?, '{}', 'uncertain', 100, ?, 'connection lost', datetime('now'))`
  ).run(job.lastInsertRowid, draft.lastInsertRowid, topic.lastInsertRowid, `draft-${suffix}`, scheduledAt, post.lastInsertRowid);
  return {
    topicId: Number(topic.lastInsertRowid),
    draftId: Number(draft.lastInsertRowid),
    jobId: Number(job.lastInsertRowid),
    postId: Number(post.lastInsertRowid),
    itemId: Number(item.lastInsertRowid),
  };
}

function itemRow(id: number) {
  return dbMod.db().prepare(
    "SELECT status, error, resolution_outcome, resolution_note, resolved_at, resolved_by FROM publish_job_items WHERE id = ?"
  ).get(id) as {
    status: string; error: string; resolution_outcome: string | null; resolution_note: string | null;
    resolved_at: string | null; resolved_by: string | null;
  };
}

function postRow(id: number) {
  return dbMod.db().prepare(
    "SELECT tistory_url, cancelled_at, scheduled_verified, schedule_verification_detail FROM posts WHERE id = ?"
  ).get(id) as {
    tistory_url: string | null; cancelled_at: string | null; scheduled_verified: number;
    schedule_verification_detail: string | null;
  };
}

function topicStatus(id: number): string {
  return (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status;
}

function put(itemId: number, body: unknown) {
  return putRaw(String(itemId), body);
}

function putRaw(itemId: string, body: unknown) {
  return route.PUT(new Request(`http://localhost/api/publish/items/${itemId}/resolution`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }), { params: Promise.resolve({ itemId: String(itemId) }) });
}
