import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { validThumbnailCandidate } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-repair-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let repairMod: typeof import("../src/lib/draft-repair");

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  repairMod = await import("../src/lib/draft-repair");
});

beforeEach(() => {
  dbMod.db().exec("DELETE FROM content_repair_stats; DELETE FROM draft_repair_attempts; DELETE FROM draft_content_audits; DELETE FROM draft_versions; DELETE FROM draft_thumbnails; DELETE FROM drafts; DELETE FROM topics; DELETE FROM jobs;");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function insertDraft() {
  const conn = dbMod.db();
  const topic = conn.prepare("INSERT INTO topics (title, keyword, category, status) VALUES ('속도 안내', '속도', 'AI', 'review')").run();
  const draft = conn.prepare(
    `INSERT INTO drafts (topic_id, title, meta_description, body_md, tags, revision)
     VALUES (?, '응답 속도 안내', '응답 속도 조건을 설명합니다.', '응답은 5~10초 안에 나옵니다.', '속도,안내,AI,도구', 0)`
  ).run(topic.lastInsertRowid);
  const draftId = Number(draft.lastInsertRowid);
  store.insertDraftContentAudit(conn, {
    draftId,
    draftRevision: 0,
    title: "응답 속도 안내",
    metaDescription: "응답 속도 조건을 설명합니다.",
    bodyMd: "응답은 5~10초 안에 나옵니다.",
    modelId: "test",
    generatedAt: "2026-07-12",
    evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    collectionErrors: [],
  });
  return draftId;
}

describe("persisted draft repair", () => {
  for (const interruption of ["deadline", "cancel"]) {
    it(`does not persist ${interruption} or a late provider result`, async (t) => {
      const { anthropic } = await import("../src/lib/anthropic");
      const { defaultContentRepairDependencies } = await import("../src/lib/content-repair");
      const draftId = insertDraft();
      const conn = dbMod.db();
      const original = conn.prepare("SELECT * FROM drafts WHERE id = ?").get(draftId);
      const audit = conn.prepare("SELECT * FROM draft_content_audits WHERE draft_id = ?").get(draftId);
      const parent = new AbortController();
      let finish!: (value: unknown) => void;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      t.mock.method(anthropic().messages, "stream", () => ({
        finalMessage: () => new Promise((resolve) => { finish = resolve; }),
      }));
      const rejected = assert.rejects(repairMod.repairDraft(
        { draftId, expectedRevision: 0, regenerateImage: false },
        { engine: defaultContentRepairDependencies },
        { signal: parent.signal }
      ), { name: interruption === "deadline" ? "TimeoutError" : "AbortError" });
      if (interruption === "deadline") t.mock.timers.tick(600_000);
      else parent.abort();
      await rejected;
      finish({ stop_reason: "end_turn", content: [{ type: "text", text: "<title>응답 속도 안내</title><meta>응답 속도 조건을 설명합니다.</meta><body>응답 속도는 실행 환경에 따라 달라집니다.</body>" }] });
      await nextTurn();
      assert.deepEqual(conn.prepare("SELECT * FROM drafts WHERE id = ?").get(draftId), original);
      assert.deepEqual(conn.prepare("SELECT * FROM draft_content_audits WHERE draft_id = ?").get(draftId), audit);
      assert.equal((conn.prepare("SELECT COUNT(*) count FROM draft_repair_attempts").get() as { count: number }).count, 0);
      assert.equal((conn.prepare("SELECT COUNT(*) count FROM draft_versions").get() as { count: number }).count, 0);
    });
  }

  it("uses CAS, records receipts and stats, invalidates and regenerates image", async () => {
    const draftId = insertDraft();
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = ? WHERE draft_id = ?")
      .run(JSON.stringify(["optional related article fetch failed"]), draftId);
    let images = 0;
    const candidate = await validThumbnailCandidate();
    const result = await repairMod.repairDraft(
      { draftId, expectedRevision: 0, regenerateImage: true },
      {
        engine: {
          rewrite: async ({ content }) => ({ ...content, bodyMd: "응답 속도는 실행 환경에 따라 달라집니다." }),
        },
        generateThumbnails: async function* () {
          images++;
          yield { key: "main", status: "done", candidate };
        },
      }
    );
    assert.equal(result.changed, true);
    assert.equal(result.imageRegenerated, true);
    assert.equal(images, 1);
    const draft = dbMod.db().prepare("SELECT revision, selected_thumbnail_key FROM drafts WHERE id = ?").get(draftId);
    assert.deepEqual(draft, { revision: 2, selected_thumbnail_key: "main" });
    const inheritedAudit = dbMod.db()
      .prepare("SELECT quality_state, collection_errors FROM draft_content_audits WHERE draft_id = ? AND draft_revision = 2")
      .get(draftId) as { quality_state: string; collection_errors: string };
    assert.equal(inheritedAudit.quality_state, result.qualityState);
    assert.deepEqual(JSON.parse(inheritedAudit.collection_errors), ["optional related article fetch failed"]);
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_repair_attempts").get() as { count: number }).count, 1);
    assert.ok((dbMod.db().prepare("SELECT COUNT(*) count FROM content_repair_stats").get() as { count: number }).count > 0);
  });

  it("fails CAS if the draft changes while the repair model is running", async () => {
    const draftId = insertDraft();
    dbMod.db().prepare("UPDATE drafts SET body_md = '```bash\ncommand' WHERE id = ?").run(draftId);
    store.insertDraftContentAudit(dbMod.db(), {
      draftId, draftRevision: 0, title: "응답 속도 안내", metaDescription: "응답 속도 조건을 설명합니다.",
      bodyMd: "```bash\ncommand", modelId: "test", generatedAt: "2026-07-12", collectionErrors: [],
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    });
    await assert.rejects(
      repairMod.repairDraft(
        { draftId, expectedRevision: 0, regenerateImage: false },
        {
          engine: {
            rewrite: async ({ content }) => {
              dbMod.db().prepare("UPDATE drafts SET revision = revision + 1 WHERE id = ?").run(draftId);
              return { ...content, bodyMd: "```bash\ncommand\n```" };
            },
          },
        }
      ),
      /revision changed/
    );
    assert.equal((dbMod.db().prepare("SELECT COUNT(*) count FROM draft_repair_attempts").get() as { count: number }).count, 0);
  });

  it("persists fetched evidence even when the final state remains research-required", async () => {
    const draftId = insertDraft();
    dbMod.db().prepare(
      "UPDATE drafts SET title = 'Gemini 무료와 유료 플랜 비교', body_md = '| 항목 | 무료 | 유료 |\n|---|---|---|\n| 대상 | 개인 | 업무 |' WHERE id = ?"
    ).run(draftId);
    store.insertDraftContentAudit(dbMod.db(), {
      draftId, draftRevision: 0, title: "Gemini 무료와 유료 플랜 비교", metaDescription: "플랜 비교입니다.",
      bodyMd: "| 항목 | 무료 | 유료 |\n|---|---|---|\n| 대상 | 개인 | 업무 |", modelId: "test", generatedAt: "2026-07-12", collectionErrors: ["old collection failure"],
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    });
    const result = await repairMod.repairDraft(
      { draftId, expectedRevision: 0, regenerateImage: false },
      {
        engine: {
          rewrite: async ({ content }) => content,
          fetchEvidence: async () => ({
            errors: ["fresh collection failure", "old collection failure"],
            entries: [{
              id: "receipt-only", type: "OFFICIAL_SOURCE", source: "Google help",
              sourceUrl: "https://example.test/help", fact: "Gemini 도움말", excerpt: "도움말",
              retrievedAt: "2026-07-12",
            }],
          }),
        },
      }
    );
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
    const audit = dbMod.db().prepare("SELECT evidence_bundle, quality_state, collection_errors FROM draft_content_audits WHERE draft_id = ? AND draft_revision = 0")
      .get(draftId) as { evidence_bundle: string; quality_state: string; collection_errors: string };
    assert.equal(audit.quality_state, "RESEARCH_REQUIRED");
    assert.equal(JSON.parse(audit.evidence_bundle).entries.some((entry: { id: string }) => entry.id === "receipt-only"), true);
    assert.deepEqual(JSON.parse(audit.collection_errors), ["old collection failure", "fresh collection failure"]);
    const receipt = dbMod.db().prepare("SELECT compact_diff FROM draft_repair_attempts WHERE draft_id = ?").get(draftId) as { compact_diff: string };
    assert.ok(receipt.compact_diff.includes("old collection failure"));
    assert.ok(receipt.compact_diff.includes("fresh collection failure"));
  });

  it("retains a diagnostic for malformed historical collection errors", async () => {
    const draftId = insertDraft();
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = ? WHERE draft_id = ?")
      .run("legacy collection failure", draftId);
    await repairMod.repairDraft({ draftId, expectedRevision: 0, regenerateImage: false }, {
      engine: { rewrite: async ({ content, collectionErrors }) => {
        assert.deepEqual(collectionErrors, ["invalid persisted collection_errors: legacy collection failure"]);
        return { ...content, bodyMd: "응답 속도는 실행 환경에 따라 달라집니다." };
      } },
    });
    const row = dbMod.db().prepare("SELECT collection_errors FROM draft_content_audits WHERE draft_id = ? AND draft_revision = 1")
      .get(draftId) as { collection_errors: string };
    assert.deepEqual(JSON.parse(row.collection_errors), ["invalid persisted collection_errors: legacy collection failure"]);
  });

  it("persists refreshed active errors while retaining resolved critical failures and coverage in receipts", async () => {
    const draftId = insertDraft();
    const sourceUrl = "https://code.visualstudio.com/docs/editing/intellisense";
    const selector = "/You can trigger IntelliSense/";
    const historical = `${sourceUrl} missing critical selector: ${selector}`;
    const optional = `${sourceUrl}: HTTP 503`;
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = ? WHERE draft_id = ?")
      .run(JSON.stringify([historical, optional]), draftId);
    const result = await repairMod.repairDraft({ draftId, expectedRevision: 0, regenerateImage: false }, {
      engine: {
        fetchEvidence: async () => ({
          entries: [{ id: "refetched", type: "OFFICIAL_SOURCE", source: "VS Code", sourceUrl,
            fact: "You can trigger IntelliSense from the command menu.", retrievedAt: "2026-09-23" }],
          errors: [],
          coverage: [{ sourceUrl, selector, retrievedAt: "2026-09-23" }],
        }),
        rewrite: async ({ content, collectionErrors }) => {
          assert.deepEqual(collectionErrors, [optional]);
          return { ...content, bodyMd: "응답 속도는 실행 환경에 따라 달라집니다." };
        },
      },
    });
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
    const audit = dbMod.db().prepare("SELECT collection_errors FROM draft_content_audits WHERE draft_id = ? AND draft_revision = ?")
      .get(draftId, result.resultRevision) as { collection_errors: string };
    assert.deepEqual(JSON.parse(audit.collection_errors), [optional]);
    const receipt = dbMod.db().prepare("SELECT compact_diff FROM draft_repair_attempts WHERE draft_id = ? AND result = 'evidence_fetched'")
      .get(draftId) as { compact_diff: string };
    assert.ok(receipt.compact_diff.includes(historical));
    assert.ok(receipt.compact_diff.includes("resolvedCollectionErrors:"));
    assert.ok(receipt.compact_diff.includes("coverage:"));
    assert.ok(receipt.compact_diff.includes(selector));
  });
});
