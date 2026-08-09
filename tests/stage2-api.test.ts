import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-stage2-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let draftsRoute: typeof import("../src/app/api/drafts/[id]/route");
let topicsRoute: typeof import("../src/app/api/topics/[id]/route");
let unscheduleRoute: typeof import("../src/app/api/publish/unschedule/[draftId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  draftsRoute = await import("../src/app/api/drafts/[id]/route");
  topicsRoute = await import("../src/app/api/topics/[id]/route");
  unscheduleRoute = await import("../src/app/api/publish/unschedule/[draftId]/route");
});

beforeEach(() => {
  const conn = dbMod.db();
  conn.exec("DELETE FROM posts; DELETE FROM draft_versions; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function insertDraft(status = "review") {
  const conn = dbMod.db();
  const topic = conn
    .prepare("INSERT INTO topics (title, category, status) VALUES (?, ?, ?)")
    .run("테스트 주제", "AI", status);
  const draft = conn
    .prepare("INSERT INTO drafts (topic_id, title, body_md, tags) VALUES (?, ?, ?, ?)")
    .run(topic.lastInsertRowid, "초안", "본문", "태그");
  return { topicId: Number(topic.lastInsertRowid), draftId: Number(draft.lastInsertRowid) };
}

describe("stage 2 API integrity", () => {
  it("rejects stale draft saves without overwriting or snapshotting", async () => {
    const { draftId } = insertDraft();
    const save = await draftsRoute.PATCH(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "첫 저장", expectedRevision: 0, snapshot: true }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(save.status, 200);
    assert.equal(((await save.json()) as { revision: number }).revision, 1);

    const stale = await draftsRoute.PATCH(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "오래된 저장", expectedRevision: 0, snapshot: true }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(stale.status, 409);
    const row = dbMod.db().prepare("SELECT title, revision FROM drafts WHERE id = ?").get(draftId) as {
      title: string;
      revision: number;
    };
    const versions = dbMod.db().prepare("SELECT COUNT(*) AS count FROM draft_versions").get() as { count: number };
    assert.deepEqual(row, { title: "첫 저장", revision: 1 });
    assert.equal(versions.count, 1);
  });

  it("strictly validates draft patch input and path without writing", async () => {
    const { draftId } = insertDraft();
    const malformed = await draftsRoute.PATCH(
      new Request(`http://localhost/api/drafts/${draftId}`, { method: "PATCH", body: "{" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as { error: string }).error, "invalid_json");

    const coerced = await draftsRoute.PATCH(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "변경", expectedRevision: "0" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(coerced.status, 400);
    assert.equal((await coerced.json() as { error: string }).error, "invalid_revision");

    const invalidBoolean = await draftsRoute.PATCH(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "변경", expectedRevision: 0, snapshot: "false" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(invalidBoolean.status, 400);
    assert.equal((await invalidBoolean.json() as { error: string }).error, "invalid_field");

    const invalidPath = await draftsRoute.PATCH(
      new Request("http://localhost/api/drafts/nope", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedRevision: 0 }),
      }),
      { params: Promise.resolve({ id: "nope" }) }
    );
    assert.equal(invalidPath.status, 400);
    assert.equal((await invalidPath.json() as { error: string }).error, "invalid_draft_id");

    assert.deepEqual(
      dbMod.db().prepare("SELECT title, revision FROM drafts WHERE id = ?").get(draftId),
      { title: "초안", revision: 0 }
    );
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM draft_versions").get() as { count: number }).count, 0);
  });

  it("retains cancelled schedule history and permits one replacement", async () => {
    const { topicId, draftId } = insertDraft("scheduled");
    const conn = dbMod.db();
    conn.prepare("UPDATE topics SET has_post_history = 1 WHERE id = ?").run(topicId);
    conn
      .prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)")
      .run(draftId, "2026-07-11T09:00:00.000Z");

    const response = await unscheduleRoute.POST(
      new Request(`http://localhost/api/publish/unschedule/${draftId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remoteDeletionConfirmed: true, note: "테스트 예약글 삭제 확인" }),
      }),
      { params: Promise.resolve({ draftId: String(draftId) }) }
    );
    assert.equal(response.status, 200);
    const cancelled = conn.prepare("SELECT cancelled_at, schedule_verification_detail FROM posts WHERE draft_id = ?").get(draftId) as {
      cancelled_at: string | null;
      schedule_verification_detail: string | null;
    };
    assert.ok(cancelled.cancelled_at);
    assert.match(cancelled.schedule_verification_detail ?? "", /테스트 예약글 삭제 확인/);
    assert.equal((conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status, "ready");
    assert.doesNotThrow(() =>
      conn.prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)").run(
        draftId,
        "2026-07-12T09:00:00.000Z"
      )
    );
    assert.throws(() => conn.prepare("INSERT INTO posts (draft_id) VALUES (?)").run(draftId));
  });

  it("requires remote deletion evidence before ordinary unschedule", async () => {
    const { draftId } = insertDraft("scheduled");
    dbMod.db().prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)")
      .run(draftId, "2026-07-11T09:00:00.000Z");
    const response = await unscheduleRoute.POST(
      new Request(`http://localhost/api/publish/unschedule/${draftId}`, { method: "POST" }),
      { params: Promise.resolve({ draftId: String(draftId) }) }
    );
    assert.equal(response.status, 400);
    assert.equal((dbMod.db().prepare("SELECT cancelled_at FROM posts WHERE draft_id = ?").get(draftId) as { cancelled_at: string | null }).cancelled_at, null);
  });

  it("allows queued, review, and ready topics without a live post to be deleted", async () => {
    for (const status of ["queued", "review", "ready"]) {
      const { topicId } = insertDraft(status);
      const deleted = await topicsRoute.DELETE(
        new Request(`http://localhost/api/topics/${topicId}`, { method: "DELETE" }),
        { params: Promise.resolve({ id: String(topicId) }) }
      );
      assert.equal(deleted.status, 200, `${status} should be deletable`);
    }

    // has_post_history는 발행 시도만으로 세워지므로 단독으로 삭제를 막지 않는다.
    const attempted = insertDraft("ready");
    dbMod.db().prepare("UPDATE topics SET has_post_history = 1 WHERE id = ?").run(attempted.topicId);
    dbMod.db()
      .prepare(
        `INSERT INTO posts (draft_id, scheduled_at, published_at, cancelled_at)
         VALUES (?, '2026-08-01T00:00:00.000Z', NULL, '2026-07-26 00:00:00')`
      )
      .run(attempted.draftId);
    const attemptedDelete = await topicsRoute.DELETE(
      new Request(`http://localhost/api/topics/${attempted.topicId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(attempted.topicId) }) }
    );
    assert.equal(attemptedDelete.status, 200);

    // 취소되지 않은 예약글이 남아 있으면 막는다.
    const live = insertDraft("ready");
    dbMod.db()
      .prepare("INSERT INTO posts (draft_id, scheduled_at, published_at) VALUES (?, ?, NULL)")
      .run(live.draftId, "2026-08-02T00:00:00.000Z");
    const blockedLive = await topicsRoute.DELETE(
      new Request(`http://localhost/api/topics/${live.topicId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(live.topicId) }) }
    );
    assert.equal(blockedLive.status, 409);
    assert.equal((await blockedLive.json() as { error: string }).error, "topic_has_live_post");

    const scheduled = insertDraft("scheduled");
    const blockedStatus = await topicsRoute.DELETE(
      new Request(`http://localhost/api/topics/${scheduled.topicId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(scheduled.topicId) }) }
    );
    assert.equal(blockedStatus.status, 409);
    assert.equal((await blockedStatus.json() as { error: string }).error, "topic_not_deletable");
  });
});
