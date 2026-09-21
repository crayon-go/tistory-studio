import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-state-deletion-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let topicRoute: typeof import("../src/app/api/topics/[id]/route");
let topicsRoute: typeof import("../src/app/api/topics/route");
let cleanupRoute: typeof import("../src/app/api/ops/cleanup/route");
let summaryRoute: typeof import("../src/app/api/ops/summary/route");
let dailyRoute: typeof import("../src/app/api/ops/daily-report/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  topicRoute = await import("../src/app/api/topics/[id]/route");
  topicsRoute = await import("../src/app/api/topics/route");
  cleanupRoute = await import("../src/app/api/ops/cleanup/route");
  summaryRoute = await import("../src/app/api/ops/summary/route");
  dailyRoute = await import("../src/app/api/ops/daily-report/route");
});
beforeEach(() => {
  dbMod.db().exec("DELETE FROM editorial_repair_receipts; DELETE FROM draft_editorial_reviews; DELETE FROM rewrite_apply_attempts; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM topics;");
});
after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it("preserves unhanded Tistory drafts through topic deletion and log cleanup", async () => {
  const row = fixture();
  publishItem(row, "scheduled", "draft");
  assert.equal((await removeTopic(row.topicId)).status, 409);
  const listed = await topicsRoute.GET().then((res) => res.json()) as { id: number; publish_in_flight: boolean }[];
  assert.equal(listed.find((r) => r.id === row.topicId)?.publish_in_flight, true);
  const cleaned = await cleanupRoute.POST().then((res) => res.json()) as { deletedJobs: number };
  assert.equal(cleaned.deletedJobs, 0);
  assert.equal((await removeTopic(row.topicId)).status, 409);
});

it("preserves a remote draft sequence even when its job history is missing", async () => {
  const row = fixture();
  dbMod.db().prepare("UPDATE drafts SET tistory_draft_sequence = 42 WHERE id = ?").run(row.draftId);
  assert.equal((await removeTopic(row.topicId)).status, 409);
  const listed = await topicsRoute.GET().then((res) => res.json()) as { has_live_post: boolean }[];
  assert.equal(listed[0].has_live_post, true);
});

it("preserves and displays uncertain effects with no post fence", async () => {
  const row = fixture();
  publishItem(row, "uncertain", "publish");
  assert.equal((await removeTopic(row.topicId)).status, 409);
  await cleanupRoute.POST();
  const summary = await summaryRoute.GET().then((res) => res.json()) as { unresolvedPublishItems: { job_id: number }[] };
  assert.equal(summary.unresolvedPublishItems[0]?.job_id, row.jobId);
  assert.equal((await removeTopic(row.topicId)).status, 409);
});

it("retains unresolved rewrite evidence even on a cancelled local post", async () => {
  const row = fixture();
  dbMod.db().prepare(`INSERT INTO posts (draft_id, tistory_url, published_at, cancelled_at)
    VALUES (?, 'https://example.test/1', NULL, datetime('now'))`).run(row.draftId);
  dbMod.db().prepare(`INSERT INTO rewrite_apply_attempts
    (job_id, page, post_id, suggestion_revision, suggested_title, state)
    VALUES (?, 'https://example.test/1', 1, 1, 'title', 'uncertain')`).run(row.jobId);
  assert.equal((await removeTopic(row.topicId)).status, 409);
  await cleanupRoute.POST();
  assert.ok(dbMod.db().prepare("SELECT id FROM jobs WHERE id = ?").get(row.jobId));
  assert.equal((await removeTopic(row.topicId)).status, 409);
});

it("keeps uncertain effects out of routine daily and summary schedules without mutating them", async () => {
  const row = fixture();
  publishItem(row, "uncertain", "publish");
  dbMod.db().prepare("UPDATE topics SET status = 'scheduled' WHERE id = ?").run(row.topicId);
  dbMod.db().prepare(`INSERT INTO posts (draft_id, scheduled_at, published_at)
    VALUES (?, datetime('now', '+1 day'), NULL)`).run(row.draftId);
  const daily = await dailyRoute.GET().then((res) => res.json()) as { upcoming: unknown[] };
  const summary = await summaryRoute.GET().then((res) => res.json()) as { upcomingScheduled: unknown[] };
  assert.equal(daily.upcoming.length, 0);
  assert.equal(summary.upcomingScheduled.length, 0);
  assert.deepEqual(dbMod.db().prepare("SELECT status FROM publish_job_items WHERE job_id = ?").get(row.jobId), { status: "uncertain" });
});

it("excludes immutable editorial references while deleting unrelated old logs", async () => {
  const row = fixture();
  dbMod.db().prepare(`INSERT INTO draft_editorial_reviews
    (job_id, draft_id, draft_revision, review_sequence, rubric_version, model_id,
     independence_mode, content_hash, scores, findings, verdict, confidence)
    VALUES (?, ?, 1, 1, 'test', 'test', 'independent_model', 'hash', '{}', '[]', 'PASS', 1)`)
    .run(row.jobId, row.draftId);
  const unrelated = oldJob();
  const result = await cleanupRoute.POST().then((res) => res.json()) as { deletedJobs: number };
  assert.equal(result.deletedJobs, 1);
  assert.ok(dbMod.db().prepare("SELECT id FROM jobs WHERE id = ?").get(row.jobId));
  assert.equal(dbMod.db().prepare("SELECT id FROM jobs WHERE id = ?").get(unrelated), undefined);
});

function oldJob() {
  return Number(dbMod.db().prepare("INSERT INTO jobs (type, status, updated_at) VALUES ('publish.run', 'succeeded', datetime('now', '-40 days'))").run().lastInsertRowid);
}
function fixture() {
  const conn = dbMod.db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('topic', 'AI', 'ready')").run().lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'draft')").run(topicId).lastInsertRowid);
  return { topicId, draftId, jobId: oldJob() };
}
function publishItem(row: ReturnType<typeof fixture>, status: string, mode: string) {
  dbMod.db().prepare(`INSERT INTO publish_job_items
    (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status, mode)
    VALUES (?, 0, ?, ?, 'draft', 'AI', datetime('now'), '{}', ?, ?)`)
    .run(row.jobId, row.draftId, row.topicId, status, mode);
}
function removeTopic(id: number) {
  return topicRoute.DELETE(new Request("http://localhost"), { params: Promise.resolve({ id: String(id) }) });
}
