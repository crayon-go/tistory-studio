import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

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
  it("uses CAS, records receipts and stats, invalidates and regenerates image", async () => {
    const draftId = insertDraft();
    let images = 0;
    const result = await repairMod.repairDraft(
      { draftId, expectedRevision: 0, regenerateImage: true },
      {
        engine: {
          rewrite: async ({ content }) => ({ ...content, bodyMd: "응답 속도는 실행 환경에 따라 달라집니다." }),
        },
        regenerateImage: async (id, revision) => {
          images++;
          const updated = dbMod.db().prepare(
            "UPDATE drafts SET selected_thumbnail_key = 'main', revision = revision + 1 WHERE id = ? AND revision = ? RETURNING revision"
          ).get(id, revision) as { revision: number };
          store.inheritDraftContentAudit(dbMod.db(), id, revision, updated.revision);
          return updated.revision;
        },
      }
    );
    assert.equal(result.changed, true);
    assert.equal(result.imageRegenerated, true);
    assert.equal(images, 1);
    const draft = dbMod.db().prepare("SELECT revision, selected_thumbnail_key FROM drafts WHERE id = ?").get(draftId);
    assert.deepEqual(draft, { revision: 2, selected_thumbnail_key: "main" });
    const inheritedAudit = dbMod.db()
      .prepare("SELECT quality_state FROM draft_content_audits WHERE draft_id = ? AND draft_revision = 2")
      .get(draftId) as { quality_state: string };
    assert.equal(inheritedAudit.quality_state, result.qualityState);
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
      bodyMd: "| 항목 | 무료 | 유료 |\n|---|---|---|\n| 대상 | 개인 | 업무 |", modelId: "test", generatedAt: "2026-07-12", collectionErrors: [],
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    });
    const result = await repairMod.repairDraft(
      { draftId, expectedRevision: 0, regenerateImage: false },
      {
        engine: {
          rewrite: async ({ content }) => content,
          fetchEvidence: async () => ({
            errors: [],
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
    const audit = dbMod.db().prepare("SELECT evidence_bundle, quality_state FROM draft_content_audits WHERE draft_id = ? AND draft_revision = 0")
      .get(draftId) as { evidence_bundle: string; quality_state: string };
    assert.equal(audit.quality_state, "RESEARCH_REQUIRED");
    assert.equal(JSON.parse(audit.evidence_bundle).entries.some((entry: { id: string }) => entry.id === "receipt-only"), true);
  });
});
