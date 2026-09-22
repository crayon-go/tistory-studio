import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-diagnostics-api-"));
const originalDataDir = process.env.TISTORY_DATA_DIR;
process.env.TISTORY_DATA_DIR = tmpDir;

let dbMod: typeof import("../src/lib/db");
let route: typeof import("../src/app/api/ops/publish-failures/[id]/diagnostics/[file]/route");
let failureId: string;

const html = `<!doctype html><html><head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
<script>window.diagnosticExecuted = true; fetch('/api/settings');</script>
</head><body onload="window.diagnosticExecuted = true">
<img src="/api/settings" onerror="window.diagnosticExecuted = true">
<iframe srcdoc="<script>parent.diagnosticExecuted = true;</script>"></iframe>
</body></html>`;
const metadata = JSON.stringify({ url: "https://example.invalid/editor", error: "synthetic failure" });
const screenshot = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

before(async () => {
  // Import only after selecting our own sandbox; never open the default database.
  dbMod = await import("../src/lib/db");
  assert.equal(dbMod.dataDir(), tmpDir);
  route = await import("../src/app/api/ops/publish-failures/[id]/diagnostics/[file]/route");

  const dir = path.join(tmpDir, "failures", "synthetic");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "page.html"), html);
  fs.writeFileSync(path.join(dir, "metadata.json"), metadata);
  fs.writeFileSync(path.join(dir, "screenshot.png"), screenshot);

  const db = dbMod.db();
  const topicId = db.prepare("INSERT INTO topics (title, category) VALUES (?, ?)")
    .run("Diagnostic fixture", "test").lastInsertRowid;
  const draftId = db.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid;
  failureId = String(db.prepare(
    "INSERT INTO publish_failures (draft_id, topic_id, diagnostics_dir, error) VALUES (?, ?, ?, ?)",
  ).run(draftId, topicId, dir, "synthetic failure").lastInsertRowid);
});

after(() => {
  dbMod?.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.TISTORY_DATA_DIR;
  else process.env.TISTORY_DATA_DIR = originalDataDir;
});

describe("publish failure diagnostic delivery", () => {
  it("serves active HTML as inert readable text even when HTML is requested", async () => {
    const response = await route.GET(new Request(
      `http://localhost/api/ops/publish-failures/${failureId}/diagnostics/html`,
      { headers: { Accept: "text/html" } },
    ), { params: Promise.resolve({ id: failureId, file: "html" }) });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("content-disposition"), null);
    assert.equal(await response.text(), html);
  });

  for (const artifact of [
    { file: "screenshot", type: "image/png", bytes: screenshot },
    { file: "metadata", type: "application/json; charset=utf-8", bytes: Buffer.from(metadata) },
  ]) {
    it(`preserves ${artifact.file} content and inline MIME type`, async () => {
      const response = await route.GET(new Request(
        `http://localhost/api/ops/publish-failures/${failureId}/diagnostics/${artifact.file}`,
      ), { params: Promise.resolve({ id: failureId, file: artifact.file }) });

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), artifact.type);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-disposition"), null);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), artifact.bytes);
    });
  }
});
