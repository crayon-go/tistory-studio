import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-backups-"));
const configuredBackupDir = path.join(tmpDir, "configured-backups");
process.env.TISTORY_DATA_DIR = tmpDir;
process.env.TISTORY_BACKUP_DIR = configuredBackupDir;

let backups: typeof import("../src/lib/backups");
let dbMod: typeof import("../src/lib/db");
let runtime: typeof import("../src/lib/runtime-status");
let filesystem: typeof import("../src/lib/filesystem-status");

before(async () => {
  backups = await import("../src/lib/backups");
  dbMod = await import("../src/lib/db");
  runtime = await import("../src/lib/runtime-status");
  filesystem = await import("../src/lib/filesystem-status");
});

beforeEach(() => {
  fs.rmSync(configuredBackupDir, { recursive: true, force: true });
  fs.rmSync(path.join(tmpDir, "runtime"), { recursive: true, force: true });
  dbMod.db().exec("DELETE FROM rewrite_apply_attempts; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM topics;");
});

after(() => {
  dbMod.closeDb();
  delete process.env.TISTORY_BACKUP_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("database backups", () => {
  it("uses TISTORY_BACKUP_DIR and records backup kinds", async () => {
    const manual = await backups.createDbBackup("manual", new Date("2026-07-11T04:00:00.000Z"));
    const automatic = await backups.createDbBackup("automatic", new Date("2026-07-11T05:00:00.000Z"));
    const safety = await backups.createDbBackup("pre-restore", new Date("2026-07-11T06:00:00.000Z"));
    assert.equal(backups.backupDir(), configuredBackupDir);
    assert.equal(path.dirname(manual.path), configuredBackupDir);
    assert.deepEqual([manual.kind, automatic.kind, safety.kind], ["manual", "automatic", "pre-restore"]);
    assert.deepEqual(backups.listDbBackups().map((item) => item.kind), ["pre-restore", "automatic", "manual"]);
  });

  it("defaults backup storage under TISTORY_DATA_DIR", () => {
    delete process.env.TISTORY_BACKUP_DIR;
    try {
      assert.equal(backups.backupDir(), path.join(tmpDir, "backups"));
    } finally {
      process.env.TISTORY_BACKUP_DIR = configuredBackupDir;
    }
  });

  it("verifies a temporary copy without changing the live database or source", async () => {
    dbMod.db().prepare("INSERT INTO topics (title, category) VALUES ('before', 'test')").run();
    const backup = await backups.createDbBackup("manual", new Date("2026-07-11T04:00:00.000Z"));
    const sourceBefore = fs.readFileSync(backup.path);
    dbMod.db().prepare("INSERT INTO topics (title, category) VALUES ('after', 'test')").run();

    const tempBefore = verificationTempDirectories();
    const result = await backups.verifyDbBackup(backup.name);
    assert.equal(result.integrity, "ok");
    assert.equal(result.foreignKeys, "ok");
    assert.deepEqual(fs.readFileSync(backup.path), sourceBefore);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) AS count FROM topics").get() as { count: number }).count, 2);
    assert.deepEqual(verificationTempDirectories(), tempBefore);
  });

  it("rejects corrupt backups and unsafe names", async () => {
    fs.mkdirSync(configuredBackupDir, { recursive: true });
    fs.writeFileSync(path.join(configuredBackupDir, "studio-2026-07-11T04-00-00-000Z.db"), "not sqlite");
    await assert.rejects(() => backups.verifyDbBackup("studio-2026-07-11T04-00-00-000Z.db"));
    await assert.rejects(() => backups.verifyDbBackup("../studio.db"), /잘못된 백업 파일명/);
  });

  it("quarantines snapshot external writes before workers can claim restored jobs", async () => {
    const jobs = await import("../src/lib/jobs");
    const conn = dbMod.db();
    const publish = jobs.enqueueJob("publish.run", {}, { availableAtMs: 0, maxAttempts: 3, resourceKey: "tistory.write" }).job;
    const rewrite = jobs.enqueueJob("rewrite.apply", {}, { availableAtMs: 0, maxAttempts: 3, resourceKey: "tistory.write" }).job;
    assert.ok(jobs.claimJob({ id: rewrite.id, owner: "snapshot-worker" }));
    const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('snapshot', 'AI', 'ready')").run().lastInsertRowid;
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'snapshot')").run(topic).lastInsertRowid;
    conn.prepare(`INSERT INTO publish_job_items
      (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status)
      VALUES (?, 0, ?, ?, 'snapshot', 'AI', datetime('now'), '{}', 'pending')`).run(publish.id, draft, topic);
    conn.prepare(`INSERT INTO rewrite_apply_attempts
      (job_id, page, post_id, suggestion_revision, suggested_title, state, submission_token)
      VALUES (?, 'https://example.test/1', 1, 1, 'snapshot', 'submitting', 'old-token')`).run(rewrite.id);
    const backup = await backups.createDbBackup("manual", new Date("2026-07-11T04:00:00.000Z"));
    const original = fs.readFileSync(backup.path);
    conn.exec("UPDATE jobs SET status = 'succeeded'; UPDATE publish_job_items SET status = 'scheduled'; UPDATE rewrite_apply_attempts SET state = 'applied';");

    await backups.restoreDbBackup(backup.name);

    assert.deepEqual(fs.readFileSync(backup.path), original, "source snapshot is immutable");
    assert.equal(jobs.getJob(publish.id)?.status, "failed");
    assert.equal(jobs.getJob(rewrite.id)?.status, "failed");
    assert.equal(jobs.getJob(rewrite.id)?.lease_token, null);
    assert.match(jobs.getJob(publish.id)?.error ?? "", /quarantined/);
    assert.deepEqual(dbMod.db().prepare("SELECT status FROM publish_job_items").get(), { status: "uncertain" });
    assert.deepEqual(dbMod.db().prepare("SELECT state FROM rewrite_apply_attempts").get(), { state: "uncertain" });
    assert.equal(jobs.claimJob({ owner: "restored-worker", types: ["publish.run", "rewrite.apply"], nowMs: Date.now() + 86_400_000 }), null);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) n FROM job_resource_leases").get() as { n: number }).n, 0);
  });

  it("retains 14 daily and 8 older weekly representatives", () => {
    const rows = Array.from({ length: 90 }, (_, index) => fakeBackup(new Date(Date.UTC(2026, 6, 11 - index, 5)), index));
    const duplicate = fakeBackup(new Date(Date.UTC(2026, 6, 11, 4)), 999);
    const selected = backups.selectAutomaticRetention([...rows, duplicate]);
    assert.equal(selected.size, 22);
    assert.equal(selected.has(rows[0].name), true);
    assert.equal(selected.has(duplicate.name), false);
  });

  it("prunes automatic files only", () => {
    fs.mkdirSync(configuredBackupDir, { recursive: true });
    for (let index = 0; index < 90; index += 1) {
      const date = new Date(Date.UTC(2026, 6, 11 - index, 5));
      fs.writeFileSync(path.join(configuredBackupDir, backupName("auto", date)), "x");
    }
    const manual = backupName("studio", new Date("2025-01-01T00:00:00.000Z"));
    const safety = backupName("pre-restore", new Date("2025-01-02T00:00:00.000Z"));
    fs.writeFileSync(path.join(configuredBackupDir, manual), "x");
    fs.writeFileSync(path.join(configuredBackupDir, safety), "x");

    const result = backups.pruneAutomaticBackups();
    assert.equal(result.retained.length, 22);
    assert.equal(fs.existsSync(path.join(configuredBackupDir, manual)), true);
    assert.equal(fs.existsSync(path.join(configuredBackupDir, safety)), true);
  });

  it("creates and verifies a due startup backup once", async () => {
    const now = new Date("2026-07-11T04:00:00.000Z");
    const first = await backups.runDueAutomaticBackup(now);
    const duplicate = await backups.runDueAutomaticBackup(new Date("2026-07-11T05:00:00.000Z"));
    assert.equal(first?.kind, "automatic");
    assert.equal(duplicate, null);
    const state = runtime.readBackupSchedulerState();
    assert.equal(state?.lastBackupName, first?.name);
    assert.equal(state?.lastError, null);
    assert.equal(state?.retainedAutomatic, 1);
  });

  it("calculates the next local 03:00 boundary", () => {
    const before = new Date(2026, 6, 11, 2, 30);
    const sameDay = backups.nextBackupDue(before);
    assert.equal(sameDay.getDate(), 11);
    assert.equal(sameDay.getHours(), 3);
    const after = backups.nextBackupDue(new Date(2026, 6, 11, 3, 30));
    assert.equal(after.getDate(), 12);
    assert.equal(after.getHours(), 3);
  });

  it("runs the scheduler startup check and stops cleanly", async () => {
    const controller = new AbortController();
    const stop = backups.startBackupScheduler(controller.signal, {
      now: () => new Date("2026-07-11T04:00:00.000Z"),
    });
    await waitFor(() => Boolean(runtime.readBackupSchedulerState()?.lastSuccessAt));
    stop();
    assert.equal(backups.listDbBackups().filter((item) => item.kind === "automatic").length, 1);
  });
});

describe("local operations status", () => {
  it("writes atomic worker heartbeats and records graceful stop", () => {
    let now = new Date("2026-07-11T04:00:00.000Z");
    const stop = runtime.startWorkerHeartbeat("test:1", { intervalMs: 60_000, now: () => now });
    assert.equal(runtime.readWorkerRuntimeStatus(now.getTime()).status, "running");
    now = new Date("2026-07-11T04:01:00.000Z");
    assert.equal(runtime.readWorkerRuntimeStatus(now.getTime()).status, "stale");
    stop();
    assert.equal(runtime.readWorkerRuntimeStatus(now.getTime()).status, "stopped");
  });

  it("reports capacity and filesystem data sizes without following symlinks", async () => {
    fs.mkdirSync(path.join(tmpDir, "thumbnails", "1"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "failures", "one"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "thumbnails", "1", "main.jpg"), Buffer.alloc(10));
    fs.writeFileSync(path.join(tmpDir, "failures", "one", "metadata.json"), Buffer.alloc(20));
    await backups.createDbBackup();
    const outside = path.join(tmpDir, "outside.bin");
    fs.writeFileSync(outside, Buffer.alloc(100));
    fs.symlinkSync(outside, path.join(tmpDir, "thumbnails", "linked.bin"));

    const status = filesystem.getStorageOperationsStatus();
    assert.notEqual(status.data.totalBytes, null);
    assert.equal(status.breakdown.thumbnailsBytes, 10);
    assert.equal(status.breakdown.failuresBytes, 20);
    assert.ok(status.breakdown.databaseBytes > 0);
    assert.ok(status.breakdown.backupsBytes > 0);
  });
});

function fakeBackup(date: Date, index: number): import("../src/lib/ops-types").BackupInfo {
  const name = backupName("auto", date).replace(".db", `-${index}.db`);
  return { name, path: name, size: 1, createdAt: date.toISOString(), kind: "automatic" };
}

function backupName(prefix: "auto" | "studio" | "pre-restore", date: Date): string {
  return `${prefix}-${date.toISOString().replace(/[:.]/g, "-")}.db`;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function verificationTempDirectories(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("tistory-backup-verify-")).sort();
}
