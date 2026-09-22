import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { writeValidThumbnail } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-publish-history-recovery-"));
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BACKUP_DIR = path.join(tmpDir, "backups");
const scheduledAt = "2026-10-01T09:00:00.000Z";
const absentNote = "\uC784\uC2DC\uC800\uC7A5\uD568\uACFC \uAE00 \uBAA9\uB85D \uBAA8\uB450 \uD655\uC778: \uD574\uB2F9 \uAE00 \uC5C6\uC74C";
let dbMod: typeof import("../src/lib/db");
let backups: typeof import("../src/lib/backups");
let batch: typeof import("../src/lib/publish-batch");
let resolution: typeof import("../src/lib/publish-resolution");
let handoff: typeof import("../src/lib/publish-handoff");
let jobs: typeof import("../src/lib/jobs");
let worker: typeof import("../src/lib/publish-worker");
let topicsRoute: typeof import("../src/app/api/topics/[id]/route");
let unscheduleRoute: typeof import("../src/app/api/publish/unschedule/[draftId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  backups = await import("../src/lib/backups");
  batch = await import("../src/lib/publish-batch");
  resolution = await import("../src/lib/publish-resolution");
  handoff = await import("../src/lib/publish-handoff");
  jobs = await import("../src/lib/jobs");
  worker = await import("../src/lib/publish-worker");
  topicsRoute = await import("../src/app/api/topics/[id]/route");
  unscheduleRoute = await import("../src/app/api/publish/unschedule/[draftId]/route");
});

beforeEach(() => {
  dbMod.db().exec(`DELETE FROM content_experiments; DELETE FROM publish_job_items;
    DELETE FROM jobs; DELETE FROM posts; DELETE FROM drafts; DELETE FROM topics;
    DELETE FROM settings; DELETE FROM deleted_remote_effects;`);
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("deleted remote history backup guard", () => {
  it("rejects an old backup after normal cancellation and topic deletion, but restores a later snapshot", async () => {
    const fixture = insertScheduled();
    const old = await backups.createDbBackup("manual", new Date("2026-09-01T00:00:00Z"));
    const oldHash = createHash("sha256").update(fs.readFileSync(old.path)).digest("hex");
    await cancelScheduled(fixture.draftId);
    const cancelled = dbMod.db().prepare("SELECT cancelled_at FROM posts WHERE id = ?").get(fixture.postId) as { cancelled_at: string };
    assert.ok(cancelled.cancelled_at);
    assert.equal((await deleteTopic(fixture.topicId)).status, 200);
    for (const table of ["topics", "drafts", "posts", "publish_job_items"]) {
      assert.equal(count(table), 0, `${table} should be cascade deleted`);
    }
    const archived = archives();
    assert.deepEqual(archived.map(row => row.kind).sort(), ["posts", "publish_job_items", "topics"]);
    const postEvidence = JSON.parse(archived.find(row => row.kind === "posts")!.evidence);
    assert.equal(postEvidence.cancelled_at, cancelled.cancelled_at);
    assert.equal(postEvidence.tistory_url, "https://example.tistory.com/123");
    assert.equal(JSON.parse(archived.find(row => row.kind === "publish_job_items")!.evidence).post_id, fixture.postId);

    const later = await backups.createDbBackup("manual", new Date("2026-09-02T00:00:00Z"));
    await assert.rejects(() => backups.restoreDbBackup(old.name), backups.BackupRestoreConflictError);
    assert.equal(count("topics"), 0);
    assert.deepEqual(archives(), archived, "rejected restore must leave tombstones intact");
    const result = await backups.restoreDbBackup(later.name);
    assert.equal(result.restored.name, later.name);
    assert.equal(count("posts"), 0);
    assert.deepEqual(archives(), archived);
    assert.equal(createHash("sha256").update(fs.readFileSync(old.path)).digest("hex"), oldHash);
  });

  for (const kind of ["topics", "posts", "publish_job_items"]) {
    it(`rolls back the entire topic deletion when archiving ${kind} fails`, async () => {
      const fixture = insertScheduled();
      await cancelScheduled(fixture.draftId);
      const conn = dbMod.db();
      const tables = ["topics", "drafts", "posts", "publish_job_items", "content_experiments"];
      const beforeRows = tables.map(table => conn.prepare(`SELECT * FROM ${table} ORDER BY 1`).all());
      conn.exec(`CREATE TRIGGER fail_history_archive BEFORE INSERT ON deleted_remote_effects
        WHEN NEW.kind = '${kind}' BEGIN SELECT RAISE(ABORT, 'injected archive failure'); END`);
      try {
        await assert.rejects(() => deleteTopic(fixture.topicId), /injected archive failure/);
        assert.deepEqual(tables.map(table => conn.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()), beforeRows);
        assert.equal(count("deleted_remote_effects"), 0, "earlier cascade tombstones must also roll back");
        assert.deepEqual(conn.pragma("foreign_key_check"), []);
      } finally {
        conn.exec("DROP TRIGGER fail_history_archive");
      }
      assert.equal((await deleteTopic(fixture.topicId)).status, 200);
      assert.equal(count("deleted_remote_effects"), 3);
    });
  }

  it("allows an old local-only snapshot to restore after a cancelled queued item and topic deletion", async () => {
    const fixture = insertDraft();
    const jobId = insertItem(fixture, "publish");
    assert.equal(batch.cancelPublishBatch(jobId), "cancelled");
    const backup = await backups.createDbBackup("manual", new Date("2026-09-03T00:00:00Z"));
    assert.equal((await deleteTopic(fixture.topicId)).status, 200);
    assert.equal(count("deleted_remote_effects"), 0);
    await backups.restoreDbBackup(backup.name);
    assert.equal(count("topics"), 1);
    assert.equal(count("drafts"), 1);
    assert.equal(count("posts"), 0);
    assert.equal(count("deleted_remote_effects"), 0);
    assert.equal((await batch.buildPublishPlan()).readyCount, 1);
  });
});

describe("missing remote draft ledger recovery", () => {
  it("creates one terminal recovery job and uncertain receipt, including after repeated reads and reopening", async () => {
    const fixture = insertDraft(77);
    assert.equal(batch.releaseOrphanedItems(dbMod.db()), 1);
    const receipt = batch.getActivePublishBatch()!;
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.unresolved, 1);
    assert.equal(receipt.items[0].draftId, fixture.draftId);
    assert.equal(receipt.items[0].topicId, fixture.topicId);
    assert.equal(receipt.items[0].status, "uncertain");
    assert.equal(receipt.items[0].mode, "draft");
    assert.equal(receipt.items[0].postId, null);
    const job = jobs.getJob(receipt.id)!;
    assert.deepEqual(JSON.parse(job.payload!), { recovery: "missing_draft_ledger" });
    assert.equal(job.attempts, job.max_attempts);
    assert.ok(job.finished_at_ms);
    assert.equal(job.lease_token, null);
    assert.equal(jobs.claimJob({ id: receipt.id, owner: "must-not-run" }), null);
    const item = dbMod.db().prepare("SELECT payload FROM publish_job_items").get() as { payload: string };
    assert.deepEqual(JSON.parse(item.payload), { recoveredDraftSequence: 77, tags: ["recovery", "draft"] });
    for (let i = 0; i < 3; i++) {
      assert.equal(batch.releaseOrphanedItems(dbMod.db()), 0);
      assert.equal((await batch.buildPublishPlan()).readyCount, 0);
      assert.equal(batch.getActivePublishBatch()?.id, receipt.id);
      assert.equal(batch.getPublishBatch(receipt.id)?.items[0].id, receipt.items[0].id);
    }
    dbMod.closeDb();
    assert.equal(batch.getActivePublishBatch()?.items[0].id, receipt.items[0].id);
    assert.equal(count("jobs"), 1);
    assert.equal(count("publish_job_items"), 1);
    assert.equal(count("posts"), 0);
    assert.equal(sequence(fixture.draftId), 77);
  });

  it("confirms the recovered draft and completes the normal human handoff without resaving", async () => {
    const fixture = insertDraft(78);
    const receipt = batch.getActivePublishBatch()!;
    const itemId = receipt.items[0].id;
    const input = { outcome: "confirmed_draft" as const, draftSequence: 78, note: "Verified title and body in draft box" };
    assert.equal(resolution.resolvePublishItem(itemId, input).alreadyResolved, false);
    assert.equal(resolution.resolvePublishItem(itemId, input).alreadyResolved, true);
    assert.equal(batch.getPublishBatch(receipt.id)?.resolvedDraft, 1);
    assert.equal(count("posts"), 0);
    assert.equal(batch.listPublishHandoffs()[0].draftSequence, 78);
    assert.equal((await batch.buildPublishPlan()).readyCount, 0);
    const result = handoff.completePublishHandoff(itemId, {
      outcome: "published", scheduledAt, url: "https://example.tistory.com/456",
    });
    assert.ok(result.postId);
    assert.equal(count("posts"), 1);
    assert.equal(batch.listPublishHandoffs().length, 0);
    assert.equal(batch.releaseOrphanedItems(dbMod.db()), 0);
    assert.equal(count("publish_job_items"), 1);
    assert.equal((dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(fixture.topicId) as { status: string }).status, "scheduled");
    assert.equal((await batch.buildPublishPlan()).readyCount, 0);
  });

  it("explicit absence clears the surviving sequence and re-enables enqueue without another recovery receipt", async () => {
    const fixture = insertDraft(79);
    const receipt = batch.getActivePublishBatch()!;
    const input = { outcome: "confirmed_absent" as const, note: absentNote };
    assert.equal(resolution.resolvePublishItem(receipt.items[0].id, input).alreadyResolved, false);
    assert.equal(sequence(fixture.draftId), null);
    assert.equal(batch.getPublishBatch(receipt.id)?.resolvedAbsent, 1);
    assert.equal(batch.releaseOrphanedItems(dbMod.db()), 0);
    assert.equal(batch.getActivePublishBatch(), null);
    await writeValidThumbnail(tmpDir, fixture.draftId);
    const plan = await batch.buildPublishPlan();
    assert.equal(plan.readyCount, 1);
    assert.equal(plan.schedule[0].draftId, fixture.draftId);
    const queued = await batch.enqueuePublishBatch();
    assert.equal(queued.inserted, true);
    assert.equal(queued.batch.items[0].status, "pending");
    assert.equal(resolution.resolvePublishItem(receipt.items[0].id, input).alreadyResolved, true);
    assert.equal(batch.releaseOrphanedItems(dbMod.db()), 0);
    assert.equal(count("jobs"), 2);
    assert.equal(count("posts"), 0);
  });

  it("excludes any non-null sequence even when an unscheduled active post prevents ledger recovery", async () => {
    for (const value of [0, -1, 80]) {
      const fixture = insertDraft(value);
      dbMod.db().prepare("INSERT INTO posts (draft_id, published_at) VALUES (?, NULL)").run(fixture.draftId);
    }
    assert.equal(batch.releaseOrphanedItems(dbMod.db()), 0);
    assert.equal(count("publish_job_items"), 0);
    assert.equal((await batch.buildPublishPlan()).readyCount, 0);
  });
});

describe("late remote sequence worker guards", () => {
  for (const mode of ["publish", "draft"] as const) {
    for (const timing of ["before upload", "at submission fence"] as const) {
      it(`blocks ${mode} ${timing} for a directly queued job`, async () => {
        const fixture = insertDraft();
        const thumbnail = await writeValidThumbnail(tmpDir, fixture.draftId);
        const snapshot = {
          title: "Recovery fixture", html: "<p>Local test only</p>", tags: ["recovery"], category: "AI",
          thumbnailPath: path.join(tmpDir, "thumbnails", String(fixture.draftId), "main.jpg"),
          thumbnailHash: createHash("sha256").update(thumbnail).digest("hex"),
          imageAlt: "Local test", scheduledAt, homeTopic: "IT",
        };
        const jobId = insertItem(fixture, mode, JSON.stringify(snapshot));
        if (timing === "before upload") {
          dbMod.db().prepare("UPDATE drafts SET tistory_draft_sequence = 81 WHERE id = ?").run(fixture.draftId);
        }
        const claim = jobs.claimJob({ id: jobId, owner: "history-test", leaseMs: 100_000, nowMs: Date.now() + 1 });
        assert.ok(claim);
        let uploads = 0;
        let clicks = 0;
        const provider: import("../src/lib/publish-worker").PublishWorkerDependencies["upload"] = async params => {
          uploads++;
          dbMod.db().prepare("UPDATE drafts SET tistory_draft_sequence = 81 WHERE id = ?").run(fixture.draftId);
          assert.ok(params.onSubmissionStart);
          params.onSubmissionStart();
          clicks++;
          return { draftSequence: 82, url: "https://example.tistory.com/789", verifiedInList: true };
        };
        const handler = worker.createPublishJobHandler({
          ensureSession: async () => ({ ok: true, message: "mock session" }),
          checkCaptcha: async () => ({ flagged: false, detail: "mock captcha" }),
          upload: mode === "publish" ? provider : async () => assert.fail("wrong provider"),
          saveDraft: mode === "draft" ? provider : async () => assert.fail("wrong provider"),
        });
        await assert.rejects(() => handler({
          job: claim, payload: JSON.parse(claim.payload!), signal: new AbortController().signal,
          heartbeat: () => true, progress: () => true,
        }));
        assert.equal(uploads, timing === "before upload" ? 0 : 1);
        assert.equal(clicks, 0);
        assert.equal(sequence(fixture.draftId), 81);
        assert.equal(count("posts"), 0);
        const item = dbMod.db().prepare("SELECT status, post_id, error FROM publish_job_items WHERE job_id = ?").get(jobId) as {
          status: string; post_id: number | null; error: string;
        };
        assert.equal(item.status, "failed");
        assert.equal(item.post_id, null);
        assert.match(item.error, /\uC6D0\uACA9 \uC784\uC2DC\uC800\uC7A5 \uBC88\uD638/);
      });
    }
  }
});

function insertDraft(remoteSequence: number | null = null) {
  const conn = dbMod.db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('Recovery fixture', 'AI', 'ready')").run().lastInsertRowid);
  const draftId = Number(conn.prepare(`INSERT INTO drafts
    (topic_id, title, body_md, tags, tistory_category, selected_thumbnail_key, tistory_draft_sequence)
    VALUES (?, 'Recovery fixture', 'Local fixture body', 'recovery, draft', 'AI', 'main', ?)`)
    .run(topicId, remoteSequence).lastInsertRowid);
  return { topicId, draftId };
}

function insertItem(fixture: { topicId: number; draftId: number }, mode: "draft" | "publish", payload = "{}") {
  const conn = dbMod.db();
  const jobId = jobs.enqueueJob("publish.run", { mode, total: 1 }, { resourceKey: "tistory.write" }).job.id;
  conn.prepare(`INSERT INTO publish_job_items
    (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, mode)
    VALUES (?, 0, ?, ?, 'Recovery fixture', 'AI', ?, ?, ?)`)
    .run(jobId, fixture.draftId, fixture.topicId, scheduledAt, payload, mode);
  return jobId;
}

function insertScheduled() {
  const fixture = insertDraft();
  const jobId = insertItem(fixture, "publish");
  const conn = dbMod.db();
  const postId = Number(conn.prepare(`INSERT INTO posts
    (draft_id, tistory_url, scheduled_at, published_at, scheduled_verified)
    VALUES (?, 'https://example.tistory.com/123', ?, NULL, 1)`)
    .run(fixture.draftId, scheduledAt).lastInsertRowid);
  conn.prepare("UPDATE topics SET status = 'scheduled', has_post_history = 1 WHERE id = ?").run(fixture.topicId);
  conn.prepare("UPDATE publish_job_items SET status = 'scheduled', post_id = ? WHERE job_id = ?").run(postId, jobId);
  conn.prepare("UPDATE jobs SET status = 'succeeded' WHERE id = ?").run(jobId);
  return { ...fixture, jobId, postId };
}

async function cancelScheduled(draftId: number) {
  const response = await unscheduleRoute.POST(new Request("http://localhost/api/publish/unschedule", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ remoteDeletionConfirmed: true, note: "Fixture remote deletion confirmed" }),
  }), { params: Promise.resolve({ draftId: String(draftId) }) });
  assert.equal(response.status, 200);
}

function deleteTopic(topicId: number) {
  return topicsRoute.DELETE(new Request("http://localhost/api/topics", { method: "DELETE" }), {
    params: Promise.resolve({ id: String(topicId) }),
  });
}

function archives() {
  return dbMod.db().prepare("SELECT kind, entity_id, evidence FROM deleted_remote_effects ORDER BY kind, entity_id").all() as {
    kind: string; entity_id: number; evidence: string;
  }[];
}

function count(table: string) {
  return (dbMod.db().prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

function sequence(draftId: number) {
  return (dbMod.db().prepare("SELECT tistory_draft_sequence FROM drafts WHERE id = ?").get(draftId) as {
    tistory_draft_sequence: number | null;
  }).tistory_draft_sequence;
}
