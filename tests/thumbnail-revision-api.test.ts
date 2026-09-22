import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, it, mock } from "node:test";
import { parseSSE } from "../src/lib/sse";
import type { SlotState } from "../src/lib/thumbnails-types";
import { validThumbnailBuffer } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thumbnail-revision-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let route: typeof import("../src/app/api/drafts/[id]/thumbnails/route");
let slotRoute: typeof import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
let imageBase64: string;
type SlotResponse = SlotState & { baseRevision: number | null; revision: number | null };

before(async () => {
  // Keep optional system OCR out of this API revision test.
  mock.method(childProcess, "spawnSync", (command: string) => {
    assert.equal(command, "tesseract");
    return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 1, signal: null };
  });
  dbMod = await import("../src/lib/db");
  route = await import("../src/app/api/drafts/[id]/thumbnails/route");
  slotRoute = await import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
  imageBase64 = (await validThumbnailBuffer()).toString("base64");
  dbMod.db().exec(`
    INSERT INTO topics (id, title, category) VALUES (1, 'Topic', 'Test');
    INSERT INTO drafts (id, topic_id, title, body_md)
    VALUES (1, 1, 'Connection problem', 'Short article.');
  `);
});

beforeEach(() => {
  dbMod.db().exec("UPDATE drafts SET revision = 3, selected_thumbnail_key = NULL WHERE id = 1");
  process.env.AZURE_OPENAI_ENDPOINT = "https://thumbnail-provider.invalid/openai/v1";
  process.env.AZURE_OPENAI_API_KEY = "fixture-only";
});

after(() => {
  mock.restoreAll();
  dbMod?.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function post(streaming: boolean): Promise<SlotResponse[]> {
  const request = new Request("http://localhost/api/drafts/1/thumbnails", { method: "POST" });
  const params = Promise.resolve({ id: "1", key: "main" });
  const response = await (streaming ? route : slotRoute).POST(request, { params });
  assert.equal(response.status, 200);
  if (!streaming) return [await response.json() as SlotResponse];
  const events = [];
  for await (const event of parseSSE(response.body!)) events.push(event);
  assert.equal(events.at(-1)?.event, "done");
  return events.filter((event) => event.event === "slot").map((event) => event.data as SlotResponse);
}

for (const streaming of [false, true]) {
  const name = streaming ? "SSE POST" : "single-slot POST";
  it(`${name} returns the revision immediately before selection, not before generation`, async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      assert.equal(String(input), "https://thumbnail-provider.invalid/openai/v1/images/generations");
      // Simulate another editor saving while thumbnail generation is in flight.
      dbMod.db().exec("UPDATE drafts SET revision = revision + 1 WHERE id = 1");
      return Response.json({ data: [{ b64_json: imageBase64 }] });
    });
    const slots = await post(streaming);
    const main = slots.find((slot) => slot.key === "main")!;
    assert.equal(main.status, "done");
    assert.ok(main.candidate?.url);
    assert.equal(main.baseRevision, 4);
    assert.equal(main.revision, 5);
    assert.deepEqual(dbMod.db().prepare("SELECT revision, selected_thumbnail_key FROM drafts WHERE id = 1").get(), {
      revision: 5, selected_thumbnail_key: "main",
    });
    for (const slot of slots.filter((slot) => slot.key !== "main")) {
      assert.equal(slot.baseRevision, null);
      assert.equal(slot.revision, null);
    }
    assert.equal(fetchMock.mock.callCount(), 1);
  });

  it(`${name} returns null revisions when generation does not advance the draft`, async (t) => {
    process.env.AZURE_OPENAI_ENDPOINT = "";
    const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden"); });
    for (const slot of await post(streaming)) {
      assert.equal(slot.status, "failed");
      assert.equal(slot.baseRevision, null);
      assert.equal(slot.revision, null);
    }
    assert.deepEqual(dbMod.db().prepare("SELECT revision FROM drafts WHERE id = 1").get(), { revision: 3 });
    assert.equal(fetchMock.mock.callCount(), 0);
  });
}
