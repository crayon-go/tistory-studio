import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runModelRequest } from "../src/lib/model-request";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-editorial-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let editorial: typeof import("../src/lib/draft-editorial");
let jobs: typeof import("../src/lib/jobs");

const scores = { taskCompletion: 5, factualDiscipline: 5, titleAlignment: 5, nonDeveloperFit: 5, naturalness: 5, structure: 5 };
const pass = `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "PASS", confidence: 0.95 })}</evaluation>`;

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  editorial = await import("../src/lib/draft-editorial");
  jobs = await import("../src/lib/jobs");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM editorial_feedback_stats; DELETE FROM editorial_repair_receipts; DELETE FROM draft_editorial_reviews; DELETE FROM draft_content_audits; DELETE FROM drafts; DELETE FROM topics; DELETE FROM jobs;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function insertDraft() {
  const conn = dbMod.db();
  const topic = conn.prepare("INSERT INTO topics (title, keyword, category, status, reader_problem, search_intent) VALUES ('설정 안내', '설정', 'AI', 'review', '설정이 어려운 독자', '설정 방법')").run();
  const draft = conn.prepare("INSERT INTO drafts (topic_id, title, meta_description, body_md, revision, editorial_policy_version) VALUES (?, '설정 변경 기준 안내', '설정 변경 전후에 확인할 항목과 안전하게 되돌리는 기준을 비개발자도 이해할 수 있게 설명합니다.', '설정 변경 기준을 설명합니다.', 0, '2026-07-editorial-v1')").run(topic.lastInsertRowid);
  const draftId = Number(draft.lastInsertRowid);
  store.insertDraftContentAudit(conn, {
    draftId, draftRevision: 0, title: "설정 변경 기준 안내",
    metaDescription: "설정 변경 전후에 확인할 항목과 안전하게 되돌리는 기준을 비개발자도 이해할 수 있게 설명합니다.",
    bodyMd: "설정 변경 기준을 설명합니다.", modelId: "generator", generatedAt: "2026-07-12",
    evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] }, collectionErrors: [],
  });
  return draftId;
}

describe("persisted editorial review", () => {
  for (const rejectedProgress of [10, 75, 100]) {
    it(`does not persist when progress ${rejectedProgress} rejects without aborting the signal`, async () => {
      const draftId = insertDraft();
      let evaluations = 0;
      await assert.rejects(editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
        evaluate: async () => ++evaluations === 1
          ? `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 })}</evaluation>`
          : pass,
        repair: async () => '<patches>[{"operation":"replace_text","target":"설정 변경 기준을 설명합니다.","replacement":"설정을 바꾸기 전 확인할 기준을 설명합니다."}]</patches>',
      }, { progress: ({ percent }) => percent !== rejectedProgress }), /cancelled or lease lost/);
      assert.equal(evaluations, rejectedProgress === 10 ? 0 : 2);
      for (const table of ["draft_editorial_reviews", "editorial_repair_receipts", "draft_versions", "editorial_feedback_stats"]) {
        assert.equal((dbMod.db().prepare(`SELECT COUNT(*) count FROM ${table}`).get() as { count: number }).count, 0, table);
      }
      assert.deepEqual(dbMod.db().prepare("SELECT revision, body_md FROM drafts WHERE id = ?").get(draftId), {
        revision: 0, body_md: "설정 변경 기준을 설명합니다.",
      });
    });
  }

  for (const failure of ["progress-abort", "recorded-cancel", "token-changed", "expired", "terminal"] as const) {
    it(`fences ${failure} recorded by progress after successful model completion`, async () => {
      const draftId = insertDraft();
      const queued = editorial.enqueueDraftEditorialReview({ draftId, expectedRevision: 0 });
      const job = jobs.claimJob({ id: queued.job.id, owner: "editorial-test" });
      assert.ok(job);
      const controller = new AbortController();
      let evaluations = 0;
      let lateProgress = 0;
      const handler = editorial.createDraftEditorialJobHandler({
        evaluate: async () => ++evaluations === 1
          ? `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 })}</evaluation>`
          : pass,
        repair: async () => '<patches>[{"operation":"replace_text","target":"설정 변경 기준을 설명합니다.","replacement":"설정을 바꾸기 전 확인할 기준을 설명합니다."}]</patches>',
      });
      await assert.rejects(handler({
        job, payload: { draftId, expectedRevision: 0 }, signal: controller.signal, heartbeat: () => true,
        progress: ({ percent }) => {
          if (percent === 75) {
            lateProgress++;
            assert.equal(evaluations, 2);
            if (failure === "progress-abort" || failure === "recorded-cancel") jobs.requestJobCancellation(job.id);
            if (failure === "progress-abort") controller.abort();
            if (failure === "token-changed") dbMod.db().prepare("UPDATE jobs SET lease_token = 'another-claim', lease_owner = 'another-worker' WHERE id = ?").run(job.id);
            if (failure === "expired") dbMod.db().prepare("UPDATE jobs SET lease_expires_at_ms = ? WHERE id = ?").run(Date.now() - 1, job.id);
            if (failure === "terminal") dbMod.db().prepare("UPDATE jobs SET status = 'cancelled' WHERE id = ?").run(job.id);
          }
          // Exercise both cancellation with a truthy callback and stale callbacks that miss lease loss.
          return true;
        },
      }), failure === "progress-abort" ? { name: "AbortError" } : /cancelled or lease lost/);
      assert.equal(lateProgress, 1);
      assert.equal(evaluations, 2);
      for (const table of ["draft_editorial_reviews", "editorial_repair_receipts", "draft_versions", "editorial_feedback_stats"]) {
        assert.equal((dbMod.db().prepare(`SELECT COUNT(*) count FROM ${table}`).get() as { count: number }).count, 0, table);
      }
      assert.deepEqual(dbMod.db().prepare("SELECT revision, body_md FROM drafts WHERE id = ?").get(draftId), {
        revision: 0, body_md: "설정 변경 기준을 설명합니다.",
      });
      assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_content_audits WHERE draft_id = ?").get(draftId) as { count: number }).count, 1);
    });
  }

  it("persists for the actual job lease and rejects a job ID without its lease token", async () => {
    const draftId = insertDraft();
    const queued = editorial.enqueueDraftEditorialReview({ draftId, expectedRevision: 0 });
    const job = jobs.claimJob({ id: queued.job.id, owner: "editorial-test" });
    assert.ok(job);
    let evaluations = 0;
    const dependencies = { evaluate: async () => { evaluations++; return pass; }, repair: async () => "" };
    await assert.rejects(editorial.reviewDraft({ draftId, expectedRevision: 0 }, dependencies, { jobId: job.id }), /lease lost/);
    assert.equal(evaluations, 0);
    await editorial.createDraftEditorialJobHandler(dependencies)({
      job, payload: { draftId, expectedRevision: 0 }, signal: new AbortController().signal,
      heartbeat: () => true, progress: () => true,
    });
    assert.equal(evaluations, 1);
    assert.deepEqual(dbMod.db().prepare("SELECT job_id FROM draft_editorial_reviews").all(), [{ job_id: job.id }]);
  });

  it("stores an immutable review and current content match", async () => {
    const draftId = insertDraft();
    dbMod.db().prepare("UPDATE drafts SET editorial_policy_version = NULL WHERE id = ?").run(draftId);
    const outcome = await editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
      evaluate: async () => pass,
      repair: async () => { throw new Error("not called"); },
      model: () => ({ modelId: "separate", independenceMode: "independent_model" }),
    });
    assert.equal(outcome.verdict, "PASS");
    assert.equal(outcome.reviewIds.length, 1);
    const row = dbMod.db().prepare("SELECT model_id, independence_mode, review_sequence FROM draft_editorial_reviews").get();
    assert.deepEqual(row, { model_id: "separate", independence_mode: "same_model_fresh_context", review_sequence: 1 });
    assert.equal(
      (dbMod.db().prepare("SELECT editorial_policy_version FROM drafts WHERE id = ?").get(draftId) as { editorial_policy_version: string }).editorial_policy_version,
      "2026-07-editorial-v1"
    );
    assert.equal(
      (dbMod.db().prepare("SELECT quality_state FROM drafts WHERE id = ?").get(draftId) as { quality_state: string }).quality_state,
      "PASSED"
    );
    assert.throws(() => dbMod.db().prepare("UPDATE draft_editorial_reviews SET verdict = 'REJECTED'").run(), /immutable/i);

    await editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
      evaluate: async () => pass,
      repair: async () => { throw new Error("not called"); },
    });
    const sequences = dbMod.db().prepare("SELECT review_sequence FROM draft_editorial_reviews ORDER BY id").all();
    assert.deepEqual(sequences, [{ review_sequence: 1 }, { review_sequence: 2 }]);
  });

  it("fails CAS without writing review receipts", async () => {
    const draftId = insertDraft();
    await assert.rejects(() => editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
      evaluate: async () => {
        dbMod.db().prepare("UPDATE drafts SET revision = revision + 1 WHERE id = ?").run(draftId);
        return pass;
      },
      repair: async () => "",
    }), /revision changed/);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_editorial_reviews").get() as { count: number }).count, 0);
  });

  it("does not persist cancelled evaluation or repair, even when dependencies return late success", async () => {
    const draftId = insertDraft();
    for (const cancelDuring of ["evaluate", "repair"]) {
      const controller = new AbortController();
      let evaluations = 0;
      let repairs = 0;
      await assert.rejects(editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
        evaluate: async () => {
          evaluations++;
          if (cancelDuring === "evaluate") { controller.abort(); return pass; }
          return `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 })}</evaluation>`;
        },
        repair: async () => {
          repairs++;
          controller.abort();
          return '<patches>[{"operation":"replace_title","replacement":"Late title"}]</patches>';
        },
      }, { signal: controller.signal }), { name: "AbortError" });
      assert.equal(evaluations, 1);
      assert.equal(repairs, cancelDuring === "repair" ? 1 : 0);
    }
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_editorial_reviews").get() as { count: number }).count, 0);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM editorial_repair_receipts").get() as { count: number }).count, 0);
    assert.equal((dbMod.db().prepare("SELECT revision FROM drafts WHERE id = ?").get(draftId) as { revision: number }).revision, 0);
  });

  for (const timedOutStage of ["initial", "repair", "final"] as const) {
    it(`propagates a local ${timedOutStage} deadline without persistence or another model call`, async () => {
      const draftId = insertDraft();
      const controller = new AbortController();
      let evaluations = 0;
      let repairs = 0;
      let finish!: (text: string) => void;
      let requestSignal: AbortSignal | undefined;
      const latePatches = '<patches>[{"operation":"replace_text","target":"설정 변경 기준을 설명합니다.","replacement":"설정을 바꾸기 전 확인할 기준을 설명합니다."}]</patches>';
      const timeout = () => runModelRequest((signal) => {
        requestSignal = signal;
        return new Promise<string>((resolve) => { finish = resolve; });
      }, { signal: controller.signal, timeoutMs: 5, maxRetries: 0 });
      await assert.rejects(editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
        evaluate: async () => {
          evaluations++;
          if (timedOutStage === "initial" || evaluations === 2) return timeout();
          return `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 })}</evaluation>`;
        },
        repair: async () => {
          repairs++;
          return timedOutStage === "repair" ? timeout() : latePatches;
        },
      }, { signal: controller.signal }), { name: "TimeoutError" });
      assert.equal(controller.signal.aborted, false);
      assert.equal(requestSignal?.aborted, true);
      assert.equal(evaluations, timedOutStage === "final" ? 2 : 1);
      assert.equal(repairs, timedOutStage === "initial" ? 0 : 1);
      finish(timedOutStage === "repair" ? latePatches : pass);
      await nextTurn();
      assert.equal(evaluations, timedOutStage === "final" ? 2 : 1);
      assert.equal(repairs, timedOutStage === "initial" ? 0 : 1);
      for (const table of ["draft_editorial_reviews", "editorial_repair_receipts", "draft_versions", "editorial_feedback_stats"]) {
        assert.equal((dbMod.db().prepare(`SELECT COUNT(*) count FROM ${table}`).get() as { count: number }).count, 0, table);
      }
      assert.deepEqual(dbMod.db().prepare("SELECT revision, body_md FROM drafts WHERE id = ?").get(draftId), {
        revision: 0, body_md: "설정 변경 기준을 설명합니다.",
      });
    });
  }

  it("passes actual collection errors and generation identity to both reviews and repair", async () => {
    const draftId = insertDraft();
    const errors = ["Official pricing page timed out", "Account policy fetch returned 403"];
    const generator = "global.anthropic.claude-sonnet-4-6";
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = ?, model_id = ? WHERE draft_id = ?")
      .run(JSON.stringify(errors), generator, draftId);
    let evaluations = 0;
    const outcome = await editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
      evaluate: async ({ context, independenceMode }) => {
        assert.deepEqual(context.collectionErrors, errors);
        assert.equal(context.generationModelId, generator);
        assert.equal(independenceMode, "same_model_fresh_context");
        return ++evaluations === 1
          ? `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "REPAIRABLE", confidence: 0.9 })}</evaluation>`
          : pass;
      },
      repair: async ({ context }) => {
        assert.deepEqual(context.collectionErrors, errors);
        return '<patches>[{"operation":"replace_text","target":"설정 변경 기준을 설명합니다.","replacement":"설정을 바꾸기 전 확인할 기준을 설명합니다."}]</patches>';
      },
      model: () => ({ modelId: generator, independenceMode: "independent_model" }),
    });
    assert.equal(outcome.changed, true);
    assert.equal(evaluations, 2);
    const detail = editorial.editorialDetail(dbMod.db(), draftId);
    assert.equal(detail.reviews[0].modelIdentity.status, "same_model");
    assert.equal(detail.reviews[0].modelIdentity.generationModelId, generator);
    assert.deepEqual(Object.keys(detail.reviews[0].scores).sort(), Object.keys(scores).sort());
  });

  it("rejects evidence, reader, and unversioned content changes during evaluation without persisting stale reviews", async () => {
    const draftId = insertDraft();
    for (const sql of [
      "UPDATE draft_content_audits SET collection_errors = '[\"new failure\"]' WHERE draft_id = ?",
      "UPDATE draft_content_audits SET evidence_bundle = json_set(evidence_bundle, '$.collectedAt', '2026-09-23') WHERE draft_id = ?",
      "UPDATE topics SET reader_problem = 'Different reader' WHERE id = (SELECT topic_id FROM drafts WHERE id = ?)",
      "UPDATE drafts SET title = 'Changed content' WHERE id = ?",
    ]) {
      await assert.rejects(() => editorial.reviewDraft({ draftId, expectedRevision: 0 }, {
        evaluate: async () => { dbMod.db().prepare(sql).run(draftId); return pass; },
        repair: async () => "",
      }), /content or evidence context changed/);
    }
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_editorial_reviews").get() as { count: number }).count, 0);
  });
});
