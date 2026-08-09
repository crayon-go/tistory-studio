import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-draft-repair-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let store: typeof import("../src/lib/content-audit-store");
let postRoute: typeof import("../src/app/api/drafts/[id]/repair/route");
let jobRoute: typeof import("../src/app/api/drafts/repair/jobs/[jobId]/route");

before(async () => {
  dbMod = await import("../src/lib/db");
  store = await import("../src/lib/content-audit-store");
  postRoute = await import("../src/app/api/drafts/[id]/repair/route");
  jobRoute = await import("../src/app/api/drafts/repair/jobs/[jobId]/route");
});

after(() => {
  dbMod.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("draft repair APIs", () => {
  it("enqueues, details, deduplicates, and cancels current-policy repair", async () => {
    const conn = dbMod.db();
    const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('repair', 'AI', 'review')").run();
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title, body_md, meta_description) VALUES (?, 'repair', '응답은 5분 안에 나옵니다.', 'repair meta')").run(topic.lastInsertRowid);
    const draftId = Number(draft.lastInsertRowid);
    store.insertDraftContentAudit(conn, {
      draftId, draftRevision: 0, title: "repair", bodyMd: "응답은 5분 안에 나옵니다.", metaDescription: "repair meta",
      modelId: "test", generatedAt: "2026-07-12", collectionErrors: [],
      evidenceBundle: { policyVersion: "2026-07-content-safety-v1", collectedAt: "2026-07-12", entries: [] },
    });
    const first = await postRoute.POST(new Request(`http://localhost/api/drafts/${draftId}/repair`, { method: "POST" }), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal(first.status, 202);
    const firstBody = await first.json() as { job: { id: number }; inserted: boolean };
    assert.equal(firstBody.inserted, true);
    const duplicate = await postRoute.POST(new Request(`http://localhost/api/drafts/${draftId}/repair`, { method: "POST" }), { params: Promise.resolve({ id: String(draftId) }) });
    assert.equal((await duplicate.json() as { inserted: boolean }).inserted, false);
    const detail = await jobRoute.GET(new Request("http://localhost"), { params: Promise.resolve({ jobId: String(firstBody.job.id) }) });
    assert.equal(detail.status, 200);
    const cancelled = await jobRoute.DELETE(new Request("http://localhost", { method: "DELETE" }), { params: Promise.resolve({ jobId: String(firstBody.job.id) }) });
    assert.equal(cancelled.status, 202);
  });

  it("rejects legacy drafts and invalid paths", async () => {
    const conn = dbMod.db();
    const topic = conn.prepare("INSERT INTO topics (title, category, status) VALUES ('legacy', 'AI', 'review')").run();
    const draft = conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'legacy')").run(topic.lastInsertRowid);
    const legacy = await postRoute.POST(new Request("http://localhost", { method: "POST" }), { params: Promise.resolve({ id: String(draft.lastInsertRowid) }) });
    assert.equal(legacy.status, 409);
    const invalid = await jobRoute.GET(new Request("http://localhost"), { params: Promise.resolve({ jobId: "abc" }) });
    assert.equal(invalid.status, 400);
  });
});
