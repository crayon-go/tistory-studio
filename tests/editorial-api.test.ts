import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-editorial-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let route: typeof import("../src/app/api/drafts/[id]/editorial/route");
let jobRoute: typeof import("../src/app/api/drafts/editorial/jobs/[jobId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  route = await import("../src/app/api/drafts/[id]/editorial/route");
  jobRoute = await import("../src/app/api/drafts/editorial/jobs/[jobId]/route");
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
