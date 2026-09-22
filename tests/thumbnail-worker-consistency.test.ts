import assert from "node:assert/strict";
import fs from "node:fs";
import asyncFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, it, mock } from "node:test";
import type { GeneratedThumbnailCandidate, generateAllThumbnailsStreaming } from "../src/lib/thumbnails";
import type { SlotKey, SlotState } from "../src/lib/thumbnails-types";
import type { StoredThumbnailCandidate } from "../src/lib/thumbnail-storage";
import { validThumbnailCandidate } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thumbnail-worker-consistency-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let jobs: typeof import("../src/lib/jobs");
let worker: typeof import("../src/lib/draft-worker");
let repair: typeof import("../src/lib/draft-repair");
let cache: typeof import("../src/lib/thumbnail-cache");
let storage: typeof import("../src/lib/thumbnail-storage");
let audit: typeof import("../src/lib/content-audit-store");
let candidate: GeneratedThumbnailCandidate;
const body = "## First\n\nCable checks.\n\n## Middle\n\nAuthentication criteria.\n\n## Last\n\nRetain logs.";
const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };

before(async () => {
  mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  dbMod = await import("../src/lib/db");
  jobs = await import("../src/lib/jobs");
  worker = await import("../src/lib/draft-worker");
  repair = await import("../src/lib/draft-repair");
  cache = await import("../src/lib/thumbnail-cache");
  storage = await import("../src/lib/thumbnail-storage");
  audit = await import("../src/lib/content-audit-store");
  candidate = await validThumbnailCandidate();
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM usage_events; DELETE FROM content_experiments; DELETE FROM draft_repair_attempts; DELETE FROM content_repair_stats; DELETE FROM topics; DELETE FROM jobs;");
  fs.rmSync(path.join(tmpDir, "thumbnails"), { recursive: true, force: true });
});

after(() => {
  mock.restoreAll();
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function fixture(kind: "worker" | "repair", generateThumbnails: typeof generateAllThumbnailsStreaming) {
  const conn = dbMod.db();
  const topicId = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('Connection problem', 'Test', ?)").run(kind === "worker" ? "drafting" : "review").lastInsertRowid);
  const controller = new AbortController();
  const draftId = () => (conn.prepare("SELECT id FROM drafts WHERE topic_id = ?").get(topicId) as { id: number }).id;
  let payload: unknown;
  let handler: import("../src/lib/job-worker").JobHandler;
  if (kind === "worker") {
    payload = { topicId, expectedDraft: null };
    handler = worker.createDraftJobHandler({
      ...worker.defaultDraftWorkerDependencies,
      async generateDraft() {
        return { draft: { title: "Connection problem", meta_description: "Cable checks", tags: [], body_md: body }, usage };
      },
      async humanize(input) {
        return { body_md: input.bodyMd, changeRate: 0, rolledBack: false, selfCheckPassed: true, selfCheckNotes: [], usage };
      },
      generateThumbnails,
      repairDraft: undefined,
      editorialReview: undefined,
    });
  } else {
    const original = `응답은 5~10초 안에 나옵니다.\n\n${body}`;
    conn.prepare("INSERT INTO drafts (topic_id, title, meta_description, body_md) VALUES (?, 'Connection problem', 'Cable checks', ?)").run(topicId, original);
    audit.insertDraftContentAudit(conn, {
      draftId: draftId(), draftRevision: 0, title: "Connection problem", metaDescription: "Cable checks", bodyMd: original,
      modelId: "fixture", generatedAt: "2026-07-12", collectionErrors: [],
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    });
    payload = { draftId: draftId(), expectedRevision: 0, regenerateImage: true };
    handler = repair.createDraftRepairJobHandler({
      engine: { rewrite: async ({ content }) => ({ ...content, bodyMd: body }) },
      generateThumbnails,
    });
  }
  const queued = jobs.enqueueJob(kind === "worker" ? "draft" : "draft.repair", payload, { availableAtMs: 0 });
  const job = jobs.claimJob({ id: queued.job.id, owner: "fixture", leaseMs: 60_000 })!;
  const warnings: string[] = [];
  const run = () => handler({
    job, payload, signal: controller.signal,
    // Use the real queue checks, without a timer, to exercise cancellation and
    // lease fencing at the commit boundary even before AbortSignal is updated.
    heartbeat: () => {
      const state = jobs.heartbeatJob(job.id, job.lease_token);
      return state.ok && !state.cancelRequested;
    },
    progress: (value) => {
      const detail = value.detail as { warning?: string; thumbsDone?: number } | undefined;
      if (detail?.warning) warnings.push(detail.warning);
      if (detail?.thumbsDone) {
        assert.equal(conn.inTransaction, false);
        assert.ok(slots(draftId()).filter((slot) => slot.status === "done").length >= detail.thumbsDone);
      }
      return true;
    },
  });
  return { run, controller, draftId, topicId, job, warnings };
}

function slots(draftId: number): SlotState[] {
  const row = dbMod.db().prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draftId) as { payload: string } | undefined;
  return row ? JSON.parse(row.payload).slots : [];
}

async function assertImage(draftId: number, key: SlotKey, expectedId = candidate.id) {
  const slot = slots(draftId).find((item) => item.key === key)!;
  assert.equal(slot.status, "done");
  assert.equal(slot.candidate!.id, expectedId);
  const stored = slot.candidate as StoredThumbnailCandidate;
  assert.ok(stored.storageKey);
  assert.match(stored.sourceContentHash, /^[a-f0-9]{64}$/);
  await cache.verifyThumbnailSnapshot(storage.thumbnailCandidateFilePath(draftId, key, stored), stored.contentHash);
  assert.equal(fs.existsSync(storage.thumbnailFilePath(draftId, key)), false);
}

for (const kind of ["worker", "repair"] as const) {
  for (const interruption of ["abort", "lease", "cancel-request", "content-edit"] as const) {
    it(`${kind} keeps main coherent when ${interruption} occurs during body staging`, async (t) => {
      let completedMain: SlotState;
      const f = fixture(kind, async function* (input) {
        const row = dbMod.db().prepare("SELECT body_md FROM drafts WHERE id = ?").get(f.draftId()) as { body_md: string };
        assert.equal(input.bodyFull, row.body_md);
        yield { key: "main", status: "done", candidate };
        await assertImage(f.draftId(), "main");
        completedMain = slots(f.draftId())[0];
        yield { key: "body1", status: "done", candidate: { ...candidate, id: "unfinished-body" } };
        assert.fail("must stop after interrupted slot");
      });
      const open = asyncFs.open;
      let injected = false;
      t.mock.method(asyncFs, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (String(args[0]).includes("body1.") && String(args[0]).endsWith(".tmp")) {
          const sync = handle.sync.bind(handle);
          t.mock.method(handle, "sync", async () => {
            assert.equal(dbMod.db().inTransaction, false);
            await sync();
            injected = true;
            if (interruption === "abort") f.controller.abort();
            if (interruption === "lease") {
              dbMod.db().prepare("UPDATE jobs SET lease_token = 'new-owner' WHERE id = ?").run(f.job.id);
              dbMod.db().prepare("UPDATE topics SET status = 'drafting' WHERE id = ?").run(f.topicId);
            }
            if (interruption === "cancel-request") jobs.requestJobCancellation(f.job.id);
            if (interruption === "content-edit") dbMod.db().prepare("UPDATE drafts SET body_md = 'Edited article', revision = revision + 1 WHERE id = ?").run(f.draftId());
          });
        }
        return handle;
      });
      if (kind === "worker" && (interruption === "abort" || interruption === "content-edit")) {
        await f.run();
        if (interruption === "content-edit") assert.ok(f.warnings.some((warning) => warning.includes("article changed")));
      } else {
        await assert.rejects(f.run, /aborted|cancelled|lease lost|article changed/i);
      }
      assert.equal(injected, true);
      assert.deepEqual(slots(f.draftId())[0], completedMain!);
      assert.notEqual(slots(f.draftId()).find((slot) => slot.key === "body1")?.status, "done");
      await assertImage(f.draftId(), "main");
      assert.equal((await cache.ensureSelectedThumbnailValid(dbMod.db(), f.draftId(), "main")).ok, true);
      assert.equal(fs.readdirSync(path.dirname(storage.thumbnailFilePath(f.draftId(), "main"))).length, 1);
      if (interruption === "lease") {
        assert.deepEqual(dbMod.db().prepare("SELECT status FROM topics WHERE id = ?").get(f.topicId), { status: "drafting" });
      }
    });
  }

  it(`${kind} cannot overwrite a newer API generation of the same slot`, async () => {
    let winner: SlotState;
    const f = fixture(kind, async function* () {
      const snapshot = cache.readThumbnailGenerationSnapshot(dbMod.db(), f.draftId())!;
      await cache.commitThumbnailResult(dbMod.db(), f.draftId(), snapshot, {
        key: "main", status: "done", candidate: { ...candidate, id: "api-winner" },
      }, f.controller.signal);
      winner = slots(f.draftId())[0];
      yield { key: "main", status: "done", candidate };
    });
    if (kind === "worker") {
      await f.run();
      assert.ok(f.warnings.some((warning) => warning.includes("thumbnail changed")));
    } else await assert.rejects(f.run, /thumbnail changed/);
    assert.deepEqual(slots(f.draftId())[0], winner!);
    await assertImage(f.draftId(), "main", "api-winner");
    assert.equal(fs.readdirSync(path.dirname(storage.thumbnailFilePath(f.draftId(), "main"))).length, 1);
  });

  it(`${kind} finishing other slots does not bulk-overwrite a later API main`, async () => {
    const f = fixture(kind, async function* () {
      yield { key: "main", status: "done", candidate };
      const snapshot = cache.readThumbnailGenerationSnapshot(dbMod.db(), f.draftId())!;
      await cache.commitThumbnailResult(dbMod.db(), f.draftId(), snapshot, {
        key: "main", status: "done", candidate: { ...candidate, id: "later-api-main" },
      }, f.controller.signal);
      yield { key: "body1", status: "done", candidate: { ...candidate, id: "worker-body" } };
    });
    await f.run();
    await assertImage(f.draftId(), "main", "later-api-main");
    await assertImage(f.draftId(), "body1", "worker-body");
  });

  it(`${kind} rolls back a failed body cache update without losing completed main`, async () => {
    let previous: SlotState[];
    const f = fixture(kind, async function* () {
      yield { key: "main", status: "done", candidate };
      previous = slots(f.draftId());
      dbMod.db().exec("CREATE TEMP TRIGGER reject_image_cache BEFORE UPDATE ON draft_thumbnails BEGIN SELECT RAISE(ABORT, 'injected cache failure'); END;");
      yield { key: "body1", status: "done", candidate };
    });
    try {
      if (kind === "worker") {
        await f.run();
        assert.ok(f.warnings.some((warning) => warning.includes("injected cache failure")));
      } else await assert.rejects(f.run, /injected cache failure/);
      assert.deepEqual(slots(f.draftId()), previous!);
      await assertImage(f.draftId(), "main");
      assert.equal(fs.readdirSync(path.dirname(storage.thumbnailFilePath(f.draftId(), "main"))).length, 1);
    } finally {
      dbMod.db().exec("DROP TRIGGER IF EXISTS reject_image_cache");
    }
  });

  it(`${kind} rejects stale main content even without a revision bump`, async () => {
    const f = fixture(kind, async function* () {
      dbMod.db().prepare("UPDATE drafts SET title = 'Edited title' WHERE id = ?").run(f.draftId());
      yield { key: "main", status: "done", candidate };
    });
    if (kind === "worker") await f.run();
    else await assert.rejects(f.run, /article changed/);
    assert.deepEqual(slots(f.draftId()), []);
    assert.equal(fs.readdirSync(path.dirname(storage.thumbnailFilePath(f.draftId(), "main"))).length, 0);
    assert.deepEqual(dbMod.db().prepare("SELECT selected_thumbnail_key FROM drafts WHERE id = ?").get(f.draftId()), { selected_thumbnail_key: null });
  });

  it(`${kind} commits optional successes even when main fails, without selecting an optional image`, async () => {
    const f = fixture(kind, async function* () {
      yield { key: "main", status: "failed", error: "injected provider failure" };
      yield { key: "body1", status: "done", candidate };
      yield { key: "outro", status: "failed", error: "injected optional failure" };
    });
    const result = await f.run();
    await assertImage(f.draftId(), "body1");
    const saved = slots(f.draftId());
    assert.equal(saved[0].status, "failed");
    assert.equal(saved.find((slot) => slot.key === "outro")!.status, "failed");
    assert.deepEqual(dbMod.db().prepare("SELECT selected_thumbnail_key FROM drafts WHERE id = ?").get(f.draftId()), { selected_thumbnail_key: null });
    if (kind === "repair") assert.equal((result as import("../src/lib/draft-repair").DraftRepairOutcome).imageRegenerated, false);
  });
}
