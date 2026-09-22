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
  dbMod.db().exec("DELETE FROM rewrite_apply_attempts; DELETE FROM publish_job_items; DELETE FROM jobs; DELETE FROM topics; DELETE FROM content_refresh_tasks; DELETE FROM content_refresh_history; DELETE FROM internal_backlinks; DELETE FROM harvest_monetized;");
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
    conn.exec("UPDATE jobs SET status = 'succeeded';");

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

  for (const [label, change] of [
    ["draft sequence without any post", "UPDATE drafts SET tistory_draft_sequence = 170"],
    ["saved draft item without any post", "UPDATE publish_job_items SET mode = 'draft', status = 'scheduled'"],
    ["uncertain draft submission", "UPDATE publish_job_items SET mode = 'draft', status = 'uncertain'"],
    ["legacy post without an item fence", "INSERT INTO posts (draft_id, tistory_url) SELECT id, 'https://example.test/170' FROM drafts"],
    ["cleared absence resolution", "UPDATE publish_job_items SET status = 'cancelled', resolution_outcome = 'confirmed_absent', resolution_note = 'checked remotely', cleared_at = datetime('now')"],
    ["detached rewrite submission", "INSERT INTO rewrite_apply_attempts (page, post_id, suggestion_revision, suggested_title, state, submission_token) VALUES ('https://example.test/170', 170, 1, 'updated', 'submitting', 'token')"],
    ["legacy rewrite history", "INSERT INTO content_refresh_history (page, completed_count, last_completed_at) VALUES ('https://example.test/170', 1, datetime('now'))"],
    ["legacy applied rewrite task", "INSERT INTO content_refresh_tasks (page, applied_at, apply_result) VALUES ('https://example.test/170', datetime('now'), '{}')"],
    ["legacy topic post history", "UPDATE topics SET has_post_history = 1"],
    ["backlink result", "INSERT INTO internal_backlinks (source_url, target_url, status) VALUES ('https://example.test/1', 'https://example.test/170', 'done')"],
    ["ad correction history", "INSERT INTO harvest_monetized (page, post_id, ads_inserted) VALUES ('https://example.test/170', '170', 2)"],
  ]) {
    it(`rejects losing a post-backup ${label} without changing either database`, async () => {
      const conn = seedRestoreDraft();
      const backup = await backups.createDbBackup();
      const source = fs.readFileSync(backup.path);
      conn.exec(change);
      const before = conn.serialize();

      await assert.rejects(backups.restoreDbBackup(backup.name), backups.BackupRestoreConflictError);

      assert.equal(dbMod.db(), conn, "live connection must not be replaced");
      assert.deepEqual(conn.serialize(), before);
      assert.deepEqual(fs.readFileSync(backup.path), source);
      assert.equal(backups.listDbBackups().filter(row => row.kind === "pre-restore").length, 0);
      assert.equal(fs.readdirSync(tmpDir).some(name => name.startsWith(".restore-")), false);
    });
  }

  for (const [label, initial, change] of [
    ["handoff", "UPDATE publish_job_items SET mode = 'draft', status = 'scheduled'", "UPDATE publish_job_items SET handoff_at = datetime('now')"],
    ["rewrite completion", "INSERT INTO rewrite_apply_attempts (page, post_id, suggestion_revision, suggested_title, state) VALUES ('https://example.test/170', 170, 1, 'updated', 'prepared')", "UPDATE rewrite_apply_attempts SET state = 'applied', applied_at = datetime('now')"],
    ["post cancellation", "INSERT INTO posts (draft_id, tistory_url) SELECT id, 'https://example.test/170' FROM drafts", "UPDATE posts SET cancelled_at = datetime('now')"],
    ["legacy schedule confirmation", "INSERT INTO posts (draft_id, tistory_url) SELECT id, 'https://example.test/170' FROM drafts", "UPDATE posts SET scheduled_verified = 1, schedule_verification_detail = 'confirmed remotely'"],
  ]) {
    it(`rejects rolling back an existing record's ${label}`, async () => {
      const conn = seedRestoreDraft();
      conn.exec(initial);
      const backup = await backups.createDbBackup();
      conn.exec(change);
      const before = conn.serialize();
      await assert.rejects(backups.restoreDbBackup(backup.name), backups.BackupRestoreConflictError);
      assert.deepEqual(conn.serialize(), before);
    });
  }

  it("allows local edits and display cleanup when remote-effect evidence is unchanged", async () => {
    const conn = seedRestoreDraft();
    conn.exec("UPDATE publish_job_items SET mode = 'draft', status = 'scheduled'; UPDATE drafts SET tistory_draft_sequence = 170;");
    const backup = await backups.createDbBackup();
    conn.exec("UPDATE drafts SET title = 'edited locally', body_md = 'new body'; UPDATE publish_job_items SET cleared_at = datetime('now'), progress = 100; INSERT INTO topics (title, category) VALUES ('local only', 'AI');");
    dbMod.setSetting("restore-test-local-setting", "changed");

    await backups.restoreDbBackup(backup.name);

    assert.deepEqual(dbMod.db().prepare("SELECT title, tistory_draft_sequence FROM drafts").get(), { title: "snapshot", tistory_draft_sequence: 170 });
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) n FROM topics").get() as { n: number }).n, 1);
    assert.equal(backups.listDbBackups().filter(row => row.kind === "pre-restore").length, 1);
  });

  it("rechecks effects recorded while the asynchronous safety backup is being created", async (t) => {
    const conn = seedRestoreDraft();
    const backup = await backups.createDbBackup();
    const originalBackup = conn.backup.bind(conn);
    t.mock.method(conn, "backup", async (...args: Parameters<typeof conn.backup>) => {
      const result = await originalBackup(...args);
      conn.exec("UPDATE drafts SET tistory_draft_sequence = 171");
      return result;
    });

    await assert.rejects(backups.restoreDbBackup(backup.name), backups.BackupRestoreConflictError);

    assert.equal(dbMod.db(), conn);
    assert.deepEqual(conn.prepare("SELECT tistory_draft_sequence FROM drafts").get(), { tistory_draft_sequence: 171 });
    assert.equal(backups.listDbBackups().filter(row => row.kind === "pre-restore").length, 1);
    assert.equal(fs.readdirSync(tmpDir).some(name => name.startsWith(".restore-")), false);
  });

  it("normalizes a legacy post timestamp filled by candidate migration", async () => {
    const conn = seedRestoreDraft();
    conn.exec("INSERT INTO posts (draft_id, tistory_url, created_at, published_at) SELECT id, 'https://example.test/170', NULL, '2026-09-21T00:00:00Z' FROM drafts");
    const backup = await backups.createDbBackup();
    const original = fs.readFileSync(backup.path);

    await backups.restoreDbBackup(backup.name);

    assert.deepEqual(fs.readFileSync(backup.path), original);
    assert.deepEqual(dbMod.db().prepare("SELECT created_at, published_at FROM posts").get(), {
      created_at: "2026-09-21T00:00:00Z", published_at: "2026-09-21T00:00:00Z",
    });
  });

  it("allows local task deletion without treating a detached applied attempt as a new effect", async () => {
    const conn = seedRestoreDraft();
    const task = conn.prepare("INSERT INTO content_refresh_tasks (page, applied_at) VALUES ('https://example.test/170', datetime('now'))").run().lastInsertRowid;
    conn.prepare(`INSERT INTO rewrite_apply_attempts
      (task_id, page, post_id, suggestion_revision, suggested_title, state, applied_at)
      VALUES (?, 'https://example.test/170', 170, 1, 'updated', 'applied', datetime('now'))`).run(task);
    const backup = await backups.createDbBackup();
    conn.exec("DELETE FROM content_refresh_tasks");
    assert.deepEqual(conn.prepare("SELECT task_id FROM rewrite_apply_attempts").get(), { task_id: null });

    await backups.restoreDbBackup(backup.name);

    assert.deepEqual(dbMod.db().prepare("SELECT task_id, state FROM rewrite_apply_attempts").get(), { task_id: Number(task), state: "applied" });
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

  it("replaces a corrupt current-day automatic backup without changing invalid evidence", async () => {
    const now = new Date(2026, 6, 11, 4);
    fs.mkdirSync(configuredBackupDir, { recursive: true });
    const corruptPath = path.join(configuredBackupDir, backupName("auto", now));
    const evidence = Buffer.from("not sqlite");
    fs.writeFileSync(corruptPath, evidence);
    // A crashed writer may also leave an empty reserved filename.
    const emptyPath = path.join(configuredBackupDir, backupName("auto", new Date(now.getTime() + 1)));
    fs.writeFileSync(emptyPath, "");

    assert.equal(await backups.automaticBackupDue(now), true);
    const replacement = await backups.runDueAutomaticBackup(now);

    assert.ok(replacement);
    assert.notEqual(replacement.path, corruptPath);
    assert.notEqual(replacement.path, emptyPath);
    assert.equal((await backups.verifyDbBackup(replacement.name)).integrity, "ok");
    assert.deepEqual(fs.readFileSync(corruptPath), evidence);
    assert.equal(fs.statSync(emptyPath).size, 0);
    assert.equal(await backups.automaticBackupDue(now), false);
    assert.equal(await backups.runDueAutomaticBackup(now), null);

    await backups.runDueAutomaticBackup(new Date(2026, 6, 12, 4));
    assert.deepEqual(fs.readFileSync(corruptPath), evidence, "later retention must preserve invalid evidence");
    assert.equal(fs.statSync(emptyPath).size, 0);
  });

  it("recovers on scheduler restart after verification fails on a completed backup file", async (t) => {
    const now = new Date(2026, 6, 11, 4);
    const conn = dbMod.db();
    const originalBackup = conn.backup.bind(conn);
    const evidence = Buffer.from("injected corruption before verification");
    const failingBackup = t.mock.method(conn, "backup", async (...args: Parameters<typeof conn.backup>) => {
      const result = await originalBackup(...args);
      fs.writeFileSync(args[0], evidence);
      return result;
    });
    const errors: unknown[] = [];
    const stopFailed = backups.startBackupScheduler(new AbortController().signal, {
      now: () => now,
      onError: (error) => { errors.push(error); },
    });
    try {
      await waitFor(() => errors.length === 1);
    } finally {
      await stopFailed();
      failingBackup.mock.restore();
    }
    assert.ok(runtime.readBackupSchedulerState()?.lastError);
    assert.equal(runtime.readBackupSchedulerState()?.lastSuccessAt, null);
    const [failed] = backups.listDbBackups();
    assert.deepEqual(fs.readFileSync(failed.path), evidence);

    const stopRecovered = backups.startBackupScheduler(new AbortController().signal, { now: () => now });
    try {
      await waitFor(() => Boolean(runtime.readBackupSchedulerState()?.lastSuccessAt));
    } finally {
      await stopRecovered();
    }
    const state = runtime.readBackupSchedulerState();
    assert.equal(state?.lastError, null);
    assert.ok(state?.lastBackupName);
    assert.notEqual(state.lastBackupName, failed.name);
    assert.equal((await backups.verifyDbBackup(state.lastBackupName)).integrity, "ok");
    assert.deepEqual(fs.readFileSync(failed.path), evidence);
    assert.equal(backups.listDbBackups().length, 2);
  });

  for (const abort of [false, true]) {
    it(`awaits an in-flight gated backup when ${abort ? "aborted" : "stopped"}`, async (t) => {
      const conn = dbMod.db();
      const originalBackup = conn.backup.bind(conn);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered = false;
      t.mock.method(conn, "backup", async (...args: Parameters<typeof conn.backup>) => {
        entered = true;
        await gate;
        assert.equal(conn.open, true, "the live DB must remain open while backing up");
        return originalBackup(...args);
      });
      const controller = new AbortController();
      const errors: unknown[] = [];
      const stop = backups.startBackupScheduler(controller.signal, {
        now: () => new Date(2026, 6, 11, 4),
        onError: (error) => { errors.push(error); },
      });
      let stopped = false;
      try {
        await waitFor(() => entered);
        if (abort) controller.abort();
        const stopping = stop().then(() => { stopped = true; });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(stopped, false);
        assert.equal(runtime.readBackupSchedulerState()?.lastSuccessAt, null);
        release();
        await stopping;
        assert.equal(stopped, true);
        assert.deepEqual(errors, []);
        const state = runtime.readBackupSchedulerState();
        assert.ok(state?.lastVerifiedAt);
        assert.ok(state?.lastBackupName);
        assert.equal((await backups.verifyDbBackup(state.lastBackupName)).integrity, "ok");
      } finally {
        release();
        await stop();
      }
    });
  }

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

function seedRestoreDraft() {
  const conn = dbMod.db();
  const job = conn.prepare("INSERT INTO jobs (type, status) VALUES ('publish.run', 'succeeded')").run().lastInsertRowid;
  const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('snapshot', 'AI', 'ready')").run().lastInsertRowid;
  const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'snapshot')").run(topic).lastInsertRowid;
  conn.prepare(`INSERT INTO publish_job_items
    (job_id, position, draft_id, topic_id, title, category, scheduled_at, payload, status)
    VALUES (?, 0, ?, ?, 'snapshot', 'AI', datetime('now'), '{}', 'pending')`).run(job, draft, topic);
  return conn;
}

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
