import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-recovery-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
before(async () => {
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
});
beforeEach(() => {
  dbMod.db().exec("DELETE FROM job_resource_leases; DELETE FROM jobs; DELETE FROM topics;");
});
after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function fixture(expectedDraft: { id: number; revision: number } | null = null, maxAttempts = 1) {
  const topicId = Number(dbMod.db().prepare(
    "INSERT INTO topics (title, category, status) VALUES ('topic', 'test', 'drafting')"
  ).run().lastInsertRowid);
  const job = jobs.enqueueJob("draft", { topicId, expectedDraft }, {
    idempotencyKey: `draft:${topicId}`, availableAtMs: 0, maxAttempts, resourceKey: `draft:${topicId}`,
  }).job;
  return { topicId, job };
}

function topicStatus(topicId: number) {
  return (dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string } | undefined)?.status;
}

function insertDraft(topicId: number, revision = 0) {
  return Number(dbMod.db().prepare(
    "INSERT INTO drafts (topic_id, title, body_md, revision) VALUES (?, 'saved title', 'saved body', ?)"
  ).run(topicId, revision).lastInsertRowid);
}

describe("interrupted draft recovery", () => {
  for (const phase of ["drafting", "repairing", "thumbnailing"]) {
    it(`recovers a SIGKILL during ${phase} without running the handler catch`, { timeout: 15_000 }, async (t) => {
      const { topicId, job } = fixture();
      const child = spawn(process.execPath, ["--import", "./scripts/test-network-guard.mjs", "--import", "tsx", "--input-type=module", "-e", `
        import { db } from './src/lib/db.ts';
        import { claimJob, updateJobProgress } from './src/lib/jobs.ts';
        const job = claimJob({ id: ${job.id}, owner: 'synthetic-worker', nowMs: 100, leaseMs: 10 });
        if (!job) throw new Error('claim failed');
        if (${JSON.stringify(phase)} !== 'drafting') {
          db().prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, 'committed', 'keep me')").run(${topicId});
        }
        db().prepare('UPDATE topics SET status = ? WHERE id = ?').run(
          ${JSON.stringify(phase === "thumbnailing" ? "thumbnailing" : "drafting")}, ${topicId});
        updateJobProgress(job.id, job.lease_token, { detail: { topicId: ${topicId}, draftId: null, phase: ${JSON.stringify(phase)} } }, { nowMs: 100, leaseMs: 10 });
        process.send('ready');
        setInterval(() => {}, 1000);
      `], { env: process.env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill("SIGKILL");
          await exited;
        }
      });
      await once(child, "message", { signal: AbortSignal.timeout(10_000) });
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 111 }), { requeued: 0, failed: 1, cancelled: 0 });
      assert.equal(topicStatus(topicId), phase === "drafting" ? "queued" : "review");
      assert.equal(jobs.getJob(job.id)?.result, null);
      assert.equal(jobs.getJob(job.id)?.status, "failed");
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM job_resource_leases").get(), { n: 0 });
      if (phase !== "drafting") assert.deepEqual(dbMod.db().prepare("SELECT body_md, revision FROM drafts").get(), { body_md: "keep me", revision: 0 });
      assert.deepEqual(jobs.recoverStaleJobs({ nowMs: 112 }), { requeued: 0, failed: 0, cancelled: 0 });
    });
  }

  it("uses an existing edited draft, not stale progress or the source revision", () => {
    const { topicId, job } = fixture();
    const draftId = insertDraft(topicId, 7);
    dbMod.db().prepare("UPDATE jobs SET payload = ?, progress = ? WHERE id = ?").run(
      JSON.stringify({ topicId, expectedDraft: { id: draftId, revision: 2 } }),
      JSON.stringify({ detail: { draftId: 9999 } }), job.id);
    const claim = jobs.claimJob({ id: job.id, owner: "worker", nowMs: 100, leaseMs: 10 })!;
    assert.equal(jobs.failJob(job.id, claim.lease_token, "interrupted"), "failed");
    assert.equal(topicStatus(topicId), "review");
    assert.deepEqual(dbMod.db().prepare("SELECT title, body_md, revision FROM drafts").get(), {
      title: "saved title", body_md: "saved body", revision: 7,
    });
  });

  for (const running of [false, true]) {
    it(`repairs ${running ? "expired running" : "pending"} cancellation using actual draft existence`, () => {
      const { topicId, job } = fixture({ id: 9999, revision: 0 });
      if (running) jobs.claimJob({ id: job.id, owner: "worker", nowMs: 100, leaseMs: 10 });
      jobs.requestJobCancellation(job.id);
      if (running) jobs.recoverStaleJobs({ nowMs: 111 });
      assert.equal(jobs.getJob(job.id)?.status, "cancelled");
      assert.equal(topicStatus(topicId), "queued");
    });
  }

  it("leaves retryable generations owned by the queue until terminal failure", () => {
    const { topicId, job } = fixture(null, 2);
    const claim = jobs.claimJob({ id: job.id, owner: "worker", nowMs: 100, leaseMs: 10 })!;
    assert.equal(jobs.failJob(job.id, claim.lease_token, "shutdown", { retryable: true, retryAtMs: 120 }), "pending");
    assert.equal(topicStatus(topicId), "drafting");
    jobs.claimJob({ id: job.id, owner: "worker2", nowMs: 120, leaseMs: 10 });
    jobs.recoverStaleJobs({ nowMs: 131 });
    assert.equal(topicStatus(topicId), "queued");
  });

  for (const scenario of ["newer job", "active owner", "wrong key", "foreign draft", "future revision", "malformed payload", "published", "deleted"]) {
    it(`does not overwrite state for ${scenario}`, () => {
      const { topicId, job } = fixture();
      if (scenario === "newer job" || scenario === "active owner") {
        jobs.enqueueJob("draft", { topicId, expectedDraft: null }, { idempotencyKey: "different-owner", availableAtMs: 1000 });
        if (scenario === "newer job") dbMod.db().prepare("UPDATE jobs SET status = 'succeeded' WHERE id != ?").run(job.id);
      }
      if (scenario === "wrong key") dbMod.db().prepare("UPDATE jobs SET idempotency_key = 'foreign' WHERE id = ?").run(job.id);
      if (scenario === "foreign draft" || scenario === "future revision") {
        const otherTopic = scenario === "foreign draft" ? fixture().topicId : topicId;
        const draftId = insertDraft(otherTopic);
        dbMod.db().prepare("UPDATE jobs SET payload = ? WHERE id = ?").run(
          JSON.stringify({ topicId, expectedDraft: { id: draftId, revision: scenario === "future revision" ? 1 : 0 } }), job.id);
      }
      if (scenario === "malformed payload") dbMod.db().prepare("UPDATE jobs SET payload = '{broken' WHERE id = ?").run(job.id);
      if (scenario === "published") dbMod.db().prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(topicId);
      if (scenario === "deleted") dbMod.db().prepare("DELETE FROM topics WHERE id = ?").run(topicId);
      const before = topicStatus(topicId);
      jobs.claimJob({ id: job.id, owner: "worker", nowMs: 100, leaseMs: 10 });
      jobs.recoverStaleJobs({ nowMs: 111, ids: [job.id] });
      assert.equal(jobs.getJob(job.id)?.status, "failed");
      assert.equal(topicStatus(topicId), before);
    });
  }

  it("rolls back the terminal job and resource release if topic repair fails", () => {
    const { topicId, job } = fixture();
    const claim = jobs.claimJob({ id: job.id, owner: "worker", nowMs: 100, leaseMs: 10 })!;
    dbMod.db().exec("CREATE TEMP TRIGGER reject_topic_recovery BEFORE UPDATE ON topics BEGIN SELECT RAISE(ABORT, 'topic repair failed'); END;");
    try {
      assert.throws(() => jobs.recoverStaleJobs({ nowMs: 111 }), /topic repair failed/);
      assert.equal(jobs.getJob(job.id)?.status, "running");
      assert.equal(jobs.getJob(job.id)?.lease_token, claim.lease_token);
      assert.equal(topicStatus(topicId), "drafting");
      assert.deepEqual(dbMod.db().prepare("SELECT COUNT(*) n FROM job_resource_leases").get(), { n: 1 });
    } finally { dbMod.db().exec("DROP TRIGGER reject_topic_recovery"); }
    // claimJob's implicit recovery uses the same transaction, even for another type.
    assert.equal(jobs.claimJob({ owner: "next", types: ["unrelated"], nowMs: 111 }), null);
    assert.equal(topicStatus(topicId), "queued");
  });
});
