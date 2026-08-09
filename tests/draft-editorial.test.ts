import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-editorial-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let editorial: typeof import("../src/lib/draft-editorial");

const scores = { taskCompletion: 5, factualDiscipline: 5, titleAlignment: 5, nonDeveloperFit: 5, naturalness: 5, structure: 5 };
const pass = `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "PASS", confidence: 0.95 })}</evaluation>`;

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  editorial = await import("../src/lib/draft-editorial");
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
    assert.deepEqual(row, { model_id: "separate", independence_mode: "independent_model", review_sequence: 1 });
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
});
