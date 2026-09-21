import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-cleanup-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let cleanup: typeof import("../src/lib/publish-cleanup");
let batchMod: typeof import("../src/lib/publish-batch");
let route: typeof import("../src/app/api/publish/cleanup/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  cleanup = await import("../src/lib/publish-cleanup");
  batchMod = await import("../src/lib/publish-batch");
  route = await import("../src/app/api/publish/cleanup/route");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM content_experiments; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("publish leftover cleanup", () => {
  it("clears cancelled items of a finished batch and hides them from the batch view", () => {
    const fixture = insertBatch([{ status: "cancelled" }, { status: "cancelled" }, { status: "scheduled" }]);
    const result = cleanup.clearPublishLeftovers();
    assert.equal(result.cancelledCleared, 2);
    assert.equal(result.uncertainCleared, 0);
    assert.equal(result.uncertainKept, 0);

    const batch = batchMod.getPublishBatch(fixture.jobId);
    assert.equal(batch?.total, 1, "취소 항목이 조회에서 빠져야 한다");
    assert.equal(batch?.items[0].status, "scheduled");
    // 이력은 지우지 않고 cleared_at만 찍는다.
    assert.equal(rawCount(fixture.jobId), 3);
  });

  it("keeps an uncertain item that still holds an active publish fence", () => {
    const fixture = insertBatch([{ status: "uncertain", withActiveFence: true }]);
    const result = cleanup.clearPublishLeftovers();
    assert.equal(result.uncertainCleared, 0);
    assert.equal(result.uncertainKept, 1, "티스토리 등록 여부를 모르는 항목은 남겨야 한다");
    // 사람 판정을 받아야 하므로 화면에 계속 떠 있어야 한다.
    assert.equal(batchMod.getActivePublishBatch()?.id, fixture.jobId);
    assert.equal(batchMod.getPublishBatch(fixture.jobId)?.unresolved, 1);
  });

  it("clears explicitly resolved residue whose fence was already cancelled", () => {
    const fixture = insertBatch([{ status: "uncertain", withCancelledFence: true }, { status: "cancelled" }]);
    dbMod.db().prepare("UPDATE publish_job_items SET resolution_outcome = 'confirmed_absent' WHERE id = ?").run(fixture.itemIds[0]);
    const result = cleanup.clearPublishLeftovers();
    assert.equal(result.uncertainCleared, 1);
    assert.equal(result.cancelledCleared, 1);
    assert.equal(result.uncertainKept, 0);
    // 미해결 uncertain이 사라지면 끝난 배치가 활성 배치로 되살아나지 않는다.
    assert.equal(batchMod.getActivePublishBatch(), null);
    assert.equal(batchMod.getPublishBatch(fixture.jobId)?.total, 0);
  });

  it("does not mistake a cancelled local fence for an explicit remote resolution", () => {
    const fixture = insertBatch([{ status: "uncertain", withCancelledFence: true }]);
    const result = cleanup.clearPublishLeftovers();
    assert.equal(result.uncertainCleared, 0);
    assert.equal(result.uncertainKept, 1);
    assert.equal(batchMod.getActivePublishBatch()?.id, fixture.jobId);
  });

  for (const mode of ["draft", "publish"]) {
    it(`keeps ${mode} uncertainty visible without a post, including previously hidden rows`, async () => {
      const fixture = insertBatch([{ status: "uncertain" }, { status: "cancelled" }]);
      dbMod.db().prepare("UPDATE publish_job_items SET mode = ?, cleared_at = datetime('now') WHERE id = ?")
        .run(mode, fixture.itemIds[0]);
      assert.equal(batchMod.getActivePublishBatch()?.id, fixture.jobId, "batch reads revive previously hidden unresolved uncertainty");
      dbMod.db().prepare("UPDATE publish_job_items SET cleared_at = datetime('now') WHERE id = ?").run(fixture.itemIds[0]);
      const response = await route.POST();
      const result = await response.json() as {
        uncertainCleared: number; uncertainKept: number; batch: { unresolved: number; items: { id: number; postId: number | null }[] };
      };
      assert.equal(result.uncertainCleared, 0);
      assert.equal(result.uncertainKept, 1);
      assert.equal(result.batch.unresolved, 1);
      assert.equal(result.batch.items[0].id, fixture.itemIds[0]);
      assert.equal(result.batch.items[0].postId, null);
      assert.equal(cleanup.clearPublishLeftovers().uncertainKept, 1);
      assert.equal(batchMod.getActivePublishBatch()?.id, fixture.jobId);
    });
  }

  it("leaves items of a still-running batch untouched", () => {
    const fixture = insertBatch([{ status: "cancelled" }], { jobStatus: "running" });
    const result = cleanup.clearPublishLeftovers();
    assert.equal(result.cancelledCleared, 0, "진행 중 배치는 화면에 그대로 있어야 한다");
    assert.equal(batchMod.getPublishBatch(fixture.jobId)?.total, 1);
  });

  it("is idempotent — a second reset clears nothing", () => {
    insertBatch([{ status: "cancelled" }]);
    assert.equal(cleanup.clearPublishLeftovers().cancelledCleared, 1);
    assert.equal(cleanup.clearPublishLeftovers().cancelledCleared, 0);
  });

  it("exposes counts and the refreshed batch over POST", async () => {
    insertBatch([{ status: "cancelled" }, { status: "uncertain", withActiveFence: true }]);
    const response = await route.POST();
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      cancelledCleared: number; uncertainCleared: number; uncertainKept: number;
      batch: { total: number } | null;
    };
    assert.equal(body.cancelledCleared, 1);
    assert.equal(body.uncertainKept, 1);
    // 남은 uncertain 때문에 배치는 여전히 화면에 뜨지만, 취소 항목은 빠져 있다.
    assert.equal(body.batch?.total, 1);
  });
});

interface ItemSpec {
  status: string;
  withActiveFence?: boolean;
  withCancelledFence?: boolean;
}

function insertBatch(specs: ItemSpec[], options: { jobStatus?: string } = {}) {
  const conn = dbMod.db();
  const job = conn.prepare(
    "INSERT INTO jobs (type, status, queue_version, available_at_ms) VALUES ('publish.run', ?, 1, 0)"
  ).run(options.jobStatus ?? "cancelled");
  const scheduledAt = "2026-07-28T05:14:00.000Z";
  const itemIds: number[] = [];
  specs.forEach((spec, position) => {
    const suffix = `${position}-${Math.random()}`;
    const topic = conn.prepare(
      "INSERT INTO topics (title, category, status) VALUES (?, 'AI', 'scheduled')"
    ).run(`topic-${suffix}`);
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, ?)").run(
      topic.lastInsertRowid, `draft-${suffix}`
    );
    let postId: number | null = null;
    if (spec.withActiveFence || spec.withCancelledFence) {
      const post = conn.prepare(
        `INSERT INTO posts (draft_id, scheduled_at, published_at, cancelled_at, scheduled_verified)
         VALUES (?, ?, NULL, ?, 0)`
      ).run(draft.lastInsertRowid, scheduledAt, spec.withCancelledFence ? "2026-07-29 00:00:00" : null);
      postId = Number(post.lastInsertRowid);
    }
    const item = conn.prepare(
      `INSERT INTO publish_job_items
         (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload,
          status, progress, post_id, finished_at)
       VALUES (?, ?, ?, ?, ?, 'AI', ?, '{}', ?, 100, ?, datetime('now'))`
    ).run(
      job.lastInsertRowid, position, draft.lastInsertRowid, topic.lastInsertRowid,
      `draft-${suffix}`, scheduledAt, spec.status, postId
    );
    itemIds.push(Number(item.lastInsertRowid));
  });
  return { jobId: Number(job.lastInsertRowid), itemIds };
}

function rawCount(jobId: number): number {
  return (dbMod.db().prepare("SELECT COUNT(*) as c FROM publish_job_items WHERE job_id = ?").get(jobId) as { c: number }).c;
}
