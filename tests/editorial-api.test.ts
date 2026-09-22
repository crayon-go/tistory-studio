import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { editorialContentHash } from "../src/lib/editorial-policy";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-editorial-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let route: typeof import("../src/app/api/drafts/[id]/editorial/route");
let jobRoute: typeof import("../src/app/api/drafts/editorial/jobs/[jobId]/route");
let editorial: typeof import("../src/lib/draft-editorial");

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  route = await import("../src/app/api/drafts/[id]/editorial/route");
  jobRoute = await import("../src/app/api/drafts/editorial/jobs/[jobId]/route");
  editorial = await import("../src/lib/draft-editorial");
});

beforeEach(() => dbMod.db().exec("DELETE FROM draft_editorial_reviews; DELETE FROM draft_content_audits; DELETE FROM drafts; DELETE FROM topics; DELETE FROM jobs;"));
after(() => { dbMod.closeDb(); fs.rmSync(tmpDir, { recursive: true, force: true }); });

function insertCurrentDraft() {
  const conn = dbMod.db();
  const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('주제', 'AI', 'review')").run();
  const draft = conn.prepare("INSERT INTO drafts (topic_id, title, meta_description, body_md) VALUES (?, '제목', '메타', '본문')").run(topic.lastInsertRowid);
  const draftId = Number(draft.lastInsertRowid);
  store.insertDraftContentAudit(conn, {
    draftId, draftRevision: 0, title: "제목", metaDescription: "메타", bodyMd: "본문", modelId: "test", generatedAt: "2026-07-12",
    evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] }, collectionErrors: [],
  });
  return draftId;
}

describe("editorial durable APIs", () => {
  const scores = { taskCompletion: 5, factualDiscipline: 5, titleAlignment: 5, nonDeveloperFit: 5, naturalness: 5, structure: 5 };
  const dependencies = {
    evaluate: async () => `<evaluation>${JSON.stringify({ scores, findings: [], verdict: "PASS", confidence: 0.95 })}</evaluation>`,
    repair: async () => { throw new Error("not called"); },
  };

  async function getDetail(draftId: number) {
    const response = await route.GET(new Request("http://localhost"), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    return await response.json() as {
      snapshot: { draftId: number; revision: number; title: string; metaDescription: string; bodyMd: string; contentHash: string; contextHash: string | null };
      current: import("../src/lib/draft-editorial").EditorialReviewView | null;
      reviews: import("../src/lib/draft-editorial").EditorialReviewView[];
    };
  }

  it("binds current review to an explicit content snapshot rather than a parallel draft GET", async () => {
    const draftId = insertCurrentDraft();
    await editorial.reviewDraft({ draftId, expectedRevision: 0 }, dependencies);
    const first = await getDetail(draftId);
    assert.ok(first.current);
    assert.deepEqual(first.snapshot, {
      draftId, revision: 0, title: "제목", metaDescription: "메타", bodyMd: "본문",
      contentHash: editorialContentHash({ title: "제목", metaDescription: "메타", bodyMd: "본문" }),
      contextHash: editorial.draftEditorialContextHash(dbMod.db(), draftId),
    });
    assert.equal(first.current.contentHash, first.snapshot.contentHash);
    assert.equal(first.current.contextHash, first.snapshot.contextHash);
    dbMod.db().prepare("UPDATE drafts SET body_md = 'New body from concurrent save', revision = 1 WHERE id = ?").run(draftId);
    store.inheritDraftContentAudit(dbMod.db(), draftId, 0, 1);
    const second = await getDetail(draftId);
    assert.equal(second.current, null);
    assert.notEqual(second.snapshot.contentHash, first.current.contentHash);
    assert.notEqual(second.snapshot.bodyMd, first.snapshot.bodyMd);
    assert.equal(first.current.contentHash, editorialContentHash(first.snapshot));
  });

  it("preserves current review across tags/category-only revisions but not editorial meta changes", async () => {
    const draftId = insertCurrentDraft();
    await editorial.reviewDraft({ draftId, expectedRevision: 0 }, dependencies);
    const first = await getDetail(draftId);
    dbMod.db().prepare("UPDATE drafts SET tags = 'new,tags', tistory_category = 'AI', revision = 1 WHERE id = ?").run(draftId);
    store.inheritDraftContentAudit(dbMod.db(), draftId, 0, 1);
    const metadataOnly = await getDetail(draftId);
    assert.ok(metadataOnly.current);
    assert.equal(metadataOnly.snapshot.revision, 1);
    assert.equal(metadataOnly.current.draftRevision, 0);
    assert.equal(metadataOnly.current.id, first.current?.id);
    assert.equal(metadataOnly.snapshot.contentHash, first.snapshot.contentHash);
    assert.equal(metadataOnly.snapshot.contextHash, first.snapshot.contextHash);
    dbMod.db().prepare("UPDATE drafts SET meta_description = 'Changed editorial meta', revision = 2 WHERE id = ?").run(draftId);
    store.inheritDraftContentAudit(dbMod.db(), draftId, 1, 2);
    assert.equal((await getDetail(draftId)).current, null);
  });

  it("invalidates current review when evidence context changes without content or revision changes", async () => {
    const draftId = insertCurrentDraft();
    await editorial.reviewDraft({ draftId, expectedRevision: 0 }, dependencies);
    const first = await getDetail(draftId);
    assert.ok(first.current);
    assert.equal(first.snapshot.contextHash, first.current.contextHash);
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = '[\"Official source unavailable\"]' WHERE draft_id = ?").run(draftId);
    const loadedDraftContextHash = dbMod.db().transaction(() => editorial.draftEditorialContextHash(dbMod.db(), draftId))();
    assert.notEqual(loadedDraftContextHash, first.current.contextHash);
    const changed = await getDetail(draftId);
    assert.equal(changed.snapshot.contentHash, first.snapshot.contentHash);
    assert.equal(changed.snapshot.contextHash, loadedDraftContextHash);
    assert.equal(changed.current, null);
    assert.equal(changed.reviews[0].id, first.current.id);
    await editorial.reviewDraft({ draftId, expectedRevision: 0 }, dependencies);
    const refreshed = await getDetail(draftId);
    assert.ok(refreshed.current);
    assert.notEqual(refreshed.current.contextHash, first.current.contextHash);
    assert.equal(refreshed.current.contextHash, refreshed.snapshot.contextHash);
    dbMod.db().prepare("UPDATE topics SET search_intent = 'Changed search intent' WHERE id = (SELECT topic_id FROM drafts WHERE id = ?)").run(draftId);
    assert.equal((await getDetail(draftId)).current, null);
  });

  it("returns a null context hash for missing, legacy, or malformed current audits", async () => {
    assert.equal(editorial.draftEditorialContextHash(dbMod.db(), 999999), null);
    const draftId = insertCurrentDraft();
    dbMod.db().prepare("UPDATE draft_content_audits SET collection_errors = 'not json' WHERE draft_id = ?").run(draftId);
    assert.equal(editorial.draftEditorialContextHash(dbMod.db(), draftId), null);
    assert.equal((await getDetail(draftId)).snapshot.contextHash, null);
    dbMod.db().prepare("DELETE FROM draft_content_audits WHERE draft_id = ?").run(draftId);
    dbMod.db().prepare("UPDATE drafts SET title = NULL, body_md = NULL, meta_description = NULL WHERE id = ?").run(draftId);
    const legacy = await getDetail(draftId);
    assert.equal(legacy.snapshot.contextHash, null);
    assert.equal(legacy.current, null);
    assert.deepEqual([legacy.snapshot.title, legacy.snapshot.metaDescription, legacy.snapshot.bodyMd], ["", "", ""]);
  });

  it("shows legacy review history conservatively without claiming verified identity or context", async () => {
    const draftId = insertCurrentDraft();
    dbMod.db().prepare(`INSERT INTO draft_editorial_reviews
      (draft_id, draft_revision, review_sequence, rubric_version, model_id, independence_mode, content_hash, scores, findings, verdict, confidence)
      VALUES (?, 0, 1, '2026-07-editorial-v1', 'opaque-reviewer', 'independent_model', ?, ?, ?, 'PASS', 0.95)`)
      .run(draftId, editorialContentHash({ title: "제목", metaDescription: "메타", bodyMd: "본문" }), JSON.stringify(scores),
        JSON.stringify([{ code: "verification_incomplete", severity: "block", detail: "Unresolved" }]));
    const detail = await getDetail(draftId);
    assert.equal(detail.current, null);
    assert.equal(detail.reviews[0].contextHash, null);
    assert.equal(detail.reviews[0].modelIdentity.status, "unverified");
    assert.equal(detail.reviews[0].independenceMode, "same_model_fresh_context");
    assert.equal(detail.reviews[0].verdict, "RESEARCH_REQUIRED");
    assert.deepEqual(detail.reviews[0].scores, scores);
  });

  it("enqueues once, hydrates, details, and cancels without live calls", async () => {
    const draftId = insertCurrentDraft();
    const ctx = { params: Promise.resolve({ id: String(draftId) }) };
    const first = await route.POST(new Request("http://localhost", { method: "POST" }), ctx);
    const firstBody = await first.json() as { job: { id: number }; inserted: boolean };
    assert.equal(first.status, 202);
    assert.equal(firstBody.inserted, true);
    const duplicate = await route.POST(new Request("http://localhost", { method: "POST" }), ctx);
    assert.equal((await duplicate.json() as { inserted: boolean }).inserted, false);
    const hydrated = await route.GET(new Request("http://localhost"), ctx);
    assert.equal((await hydrated.json() as { job: { id: number } }).job.id, firstBody.job.id);
    const jobCtx = { params: Promise.resolve({ jobId: String(firstBody.job.id) }) };
    assert.equal((await jobRoute.GET(new Request("http://localhost"), jobCtx)).status, 200);
    assert.equal((await jobRoute.DELETE(new Request("http://localhost", { method: "DELETE" }), jobCtx)).status, 202);
  });
});
