import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import asyncFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, it, mock } from "node:test";
import { parseSSE } from "../src/lib/sse";
import type { SlotKey, SlotState } from "../src/lib/thumbnails-types";
import type { StoredThumbnailCandidate } from "../src/lib/thumbnail-storage";
import { validThumbnailBuffer } from "./thumbnail-test-utils";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thumbnail-consistency-api-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let cache: typeof import("../src/lib/thumbnail-cache");
let storage: typeof import("../src/lib/thumbnail-storage");
let route: typeof import("../src/app/api/drafts/[id]/thumbnails/route");
let slotRoute: typeof import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
let buffer: Buffer;
let previous: SlotState[];
const body = "## First\n\nCable checks.\n\n## Middle\n\nAuthentication criteria.\n\n## Last\n\nRetain logs.";
const params = Promise.resolve({ id: "1", key: "main" });
type SlotResponse = Omit<SlotState, "candidate"> & {
  candidate: SlotState["candidate"] | null;
  retained: SlotState | null;
  baseRevision: number | null;
  revision: number | null;
};

before(async () => {
  mock.method(childProcess, "spawnSync", (command: string) => {
    assert.equal(command, "tesseract");
    return { pid: 0, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 1, signal: null };
  });
  dbMod = await import("../src/lib/db");
  cache = await import("../src/lib/thumbnail-cache");
  storage = await import("../src/lib/thumbnail-storage");
  route = await import("../src/app/api/drafts/[id]/thumbnails/route");
  slotRoute = await import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
  const { validateThumbnailBuffer } = await import("../src/lib/thumbnail-quality");
  const { buildVisualBrief } = await import("../src/lib/thumbnails");
  buffer = await validThumbnailBuffer();
  const validation = await validateThumbnailBuffer(buffer, { ocr: false });
  previous = (["main", "body1", "body2", "outro"] as const).map((key) => {
    const brief = buildVisualBrief({ title: "Connection problem", bodyFull: body, keyword: null, category: "Test" }, key);
    return {
      key, status: "done", candidate: {
        id: `previous-${key}`, source: "azure-openai-1.5", modelTag: "previous-model",
        fallback: true, fallbackReason: "previous primary failed", ext: "jpg",
        url: storage.thumbnailUrl(1, key, validation.sha256), contentHash: validation.sha256,
        promptVersion: "previous-prompt", brief, altText: brief.altText, validation,
      },
    };
  });
  dbMod.db().exec(`
    INSERT INTO topics (id, title, category) VALUES (1, 'Topic', 'Test');
    INSERT INTO drafts (id, topic_id, title) VALUES (1, 1, 'Connection problem');
  `);
});

beforeEach(() => {
  dbMod.db().exec("DROP TRIGGER IF EXISTS reject_cache; DROP TRIGGER IF EXISTS reject_selection; DELETE FROM draft_thumbnails");
  dbMod.db().prepare("UPDATE drafts SET title = 'Connection problem', body_md = ?, revision = 3, selected_thumbnail_key = 'main' WHERE id = 1").run(body);
  dbMod.db().prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (1, ?)").run(JSON.stringify({ slots: previous, generatedAt: "previous" }));
  fs.rmSync(path.join(tmpDir, "thumbnails"), { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpDir, "thumbnails", "1"), { recursive: true });
  for (const slot of previous) fs.writeFileSync(storage.thumbnailFilePath(1, slot.key), buffer);
  process.env.AZURE_OPENAI_ENDPOINT = "https://thumbnail-provider.invalid/openai/v1";
  process.env.AZURE_OPENAI_API_KEY = "fixture-only";
});

after(() => {
  mock.restoreAll();
  dbMod?.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function request(signal?: AbortSignal) {
  return new Request("http://localhost/api/drafts/1/thumbnails", { method: "POST", signal });
}

function provider(input: string | URL | Request) {
  assert.equal(String(input), "https://thumbnail-provider.invalid/openai/v1/images/generations");
  return Response.json({ data: [{ b64_json: buffer.toString("base64") }] });
}

function cachedSlots(): SlotState[] {
  const row = dbMod.db().prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = 1").get() as { payload: string };
  return JSON.parse(row.payload).slots;
}

function savedState() {
  return {
    draft: dbMod.db().prepare("SELECT * FROM drafts WHERE id = 1").get(),
    cache: dbMod.db().prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 1").get(),
    files: fs.readdirSync(path.join(tmpDir, "thumbnails", "1")).sort(),
  };
}

async function assertCoherent(key: SlotKey) {
  const candidate = cachedSlots().find((slot) => slot.key === key)!.candidate!;
  await cache.verifyThumbnailSnapshot(storage.thumbnailCandidateFilePath(1, key, candidate), candidate.contentHash);
  const response = await slotRoute.GET(new Request(`http://localhost${candidate.url}`), { params: Promise.resolve({ id: "1", key }) });
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), fs.readFileSync(storage.thumbnailCandidateFilePath(1, key, candidate)));
}

it("commits main before SSE success and preserves it plus prior images when cancelled during body staging", async (t) => {
  const cancellation = new AbortController();
  const synchronous = dbMod.db().pragma("synchronous", { simple: true });
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    assert.equal(dbMod.db().inTransaction, true);
    assert.equal(dbMod.db().pragma("synchronous", { simple: true }), 2);
    rename(...args);
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => provider(input));
  const open = asyncFs.open;
  t.mock.method(asyncFs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]).includes("body1.") && String(args[0]).endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => {
        await sync();
        cancellation.abort();
      });
    }
    return handle;
  });
  const response = await route.POST(request(cancellation.signal), { params });
  const events = [];
  for await (const event of parseSSE(response.body!)) {
    events.push(event);
    const slot = event.data as SlotState;
    if (event.event === "slot" && slot.status === "done") {
      assert.equal(slot.key, "main");
      assert.equal(dbMod.db().inTransaction, false);
      assert.deepEqual(cachedSlots()[0].candidate, slot.candidate);
      await assertCoherent("main");
    }
  }
  // Aborting closes SSE immediately; let the asynchronous staging cleanup finish.
  for (let i = 0; i < 100 && fs.readdirSync(path.join(tmpDir, "thumbnails", "1")).some((name) => name.endsWith(".tmp")); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal(events.some((event) => event.event === "done"), false);
  const slots = cachedSlots();
  assert.notEqual(slots[0].candidate!.id, previous[0].candidate!.id);
  assert.deepEqual(slots.slice(1), previous.slice(1));
  const stored = slots[0].candidate as StoredThumbnailCandidate;
  assert.equal(stored.sourceRevision, 3);
  assert.equal(stored.sourceContentHash, cache.readThumbnailGenerationSnapshot(dbMod.db(), 1)!.contentHash);
  assert.equal(dbMod.db().pragma("synchronous", { simple: true }), synchronous);
  assert.deepEqual(dbMod.db().prepare("SELECT revision, selected_thumbnail_key FROM drafts WHERE id = 1").get(), { revision: 4, selected_thumbnail_key: "main" });
  assert.equal(fs.readdirSync(path.join(tmpDir, "thumbnails", "1")).length, 5);
  for (const key of ["main", "body1", "body2", "outro"] as const) await assertCoherent(key);
  const validated = await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main");
  assert.equal(validated.ok, true);
  assert.equal(validated.upgradedLegacy, false);
  assert.deepEqual((await cache.collectBodyImages(dbMod.db(), 1)).map((image) => image.slot), ["body1", "body2", "outro"]);
});

for (const streaming of [false, true]) {
  const name = streaming ? "SSE" : "single-slot";
  for (const versioned of [false, true]) {
    it(`${name} failed regeneration returns retained ${versioned ? "versioned" : "legacy-file"} metadata and provenance`, async () => {
      if (versioned) {
        const snapshot = cache.readThumbnailGenerationSnapshot(dbMod.db(), 1)!;
        const committed = await cache.commitThumbnailResult(dbMod.db(), 1, snapshot, {
          key: "main", status: "done", candidate: { ...previous[0].candidate!, buffer },
        }, new AbortController().signal);
        assert.equal(committed.retained, null, "a new success is not a retained old image");
      }
      process.env.AZURE_OPENAI_ENDPOINT = "";
      const expectedSlots = cachedSlots();
      const before = savedState();
      const response = await (streaming ? route : slotRoute).POST(request(), { params });
      let results: SlotResponse[];
      if (streaming) {
        const events = [];
        for await (const event of parseSSE(response.body!)) events.push(event);
        assert.equal(events.at(-1)?.event, "done");
        results = events.filter((event) => event.event === "slot").map((event) => event.data as SlotResponse);
        assert.equal(results.length, 4);
      } else {
        results = [await response.json() as SlotResponse];
      }
      for (const result of results) {
        assert.equal(result.status, "failed");
        assert.equal(result.candidate, null);
        assert.ok(result.error);
        assert.equal(result.baseRevision, null);
        assert.equal(result.revision, null);
        assert.deepEqual(result.retained, expectedSlots.find((slot) => slot.key === result.key));
      }
      assert.deepEqual(savedState(), before);
      const validated = await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main");
      assert.equal(validated.ok, true);
      assert.equal(validated.upgradedLegacy, false);
      assert.equal(validated.candidate!.source, "azure-openai-1.5");
      assert.equal(validated.candidate!.fallbackReason, "previous primary failed");
      await assertCoherent("main");
    });
  }

  it(`${name} failed generation returns retained null when no successful slot exists`, async () => {
    dbMod.db().exec("DELETE FROM draft_thumbnails; UPDATE drafts SET selected_thumbnail_key = NULL WHERE id = 1");
    process.env.AZURE_OPENAI_ENDPOINT = "";
    const response = await (streaming ? route : slotRoute).POST(request(), { params });
    const results: SlotResponse[] = [];
    if (streaming) {
      for await (const event of parseSSE(response.body!)) {
        if (event.event === "slot") results.push(event.data as SlotResponse);
      }
    } else results.push(await response.json() as SlotResponse);
    assert.equal(results.length, streaming ? 4 : 1);
    for (const result of results) {
      assert.equal(result.status, "failed");
      assert.equal(result.candidate, null);
      assert.equal(result.retained, null);
      assert.equal(result.baseRevision, null);
      assert.equal(result.revision, null);
    }
  });

  it(`${name} rejects output if source content changes even without a revision bump`, async (t) => {
    const cached = savedState().cache;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      dbMod.db().exec("UPDATE drafts SET title = 'Different article' WHERE id = 1");
      return provider(input);
    });
    const response = await (streaming ? route : slotRoute).POST(request(), { params });
    if (streaming) {
      const events = [];
      for await (const event of parseSSE(response.body!)) events.push(event);
      assert.equal(events.at(-1)?.event, "error");
      assert.match(JSON.stringify(events.at(-1)?.data), /article changed/);
      assert.equal(events.some((event) => event.event === "slot" && (event.data as SlotState).status === "done"), false);
    } else {
      assert.equal(response.status, 409);
      assert.match((await response.json()).error, /article changed/);
    }
    assert.deepEqual(savedState().cache, cached);
    assert.equal(fs.readdirSync(path.join(tmpDir, "thumbnails", "1")).length, 4);
    await assertCoherent("main");
  });
}

it("does not upgrade an explicitly failed main from leftover legacy bytes", async () => {
  dbMod.db().prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 1").run(JSON.stringify({ slots: [{ key: "main", status: "failed" }] }));
  const before = savedState();
  const validated = await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main");
  assert.equal(validated.ok, false);
  assert.equal(validated.upgradedLegacy, false);
  assert.deepEqual(savedState(), before);
});

for (const failure of ["write", "rename", "directory-sync", "cache", "selection"] as const) {
  it(`rolls back image state on ${failure} failure`, async (t) => {
    const before = savedState();
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => provider(input));
    if (failure === "write") {
      const open = asyncFs.open;
      t.mock.method(asyncFs, "open", async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith(".tmp")) t.mock.method(handle, "writeFile", async () => { throw new Error("injected write failure"); });
        return handle;
      });
    } else if (failure === "rename") {
      t.mock.method(fs, "renameSync", () => { throw new Error("injected rename failure"); });
    } else if (failure === "directory-sync") {
      t.mock.method(fs, "fsyncSync", () => { throw new Error("injected directory-sync failure"); });
    } else if (failure === "cache") {
      dbMod.db().exec("CREATE TRIGGER reject_cache BEFORE UPDATE ON draft_thumbnails BEGIN SELECT RAISE(ABORT, 'injected cache failure'); END");
    } else {
      dbMod.db().exec("CREATE TRIGGER reject_selection BEFORE UPDATE OF selected_thumbnail_key ON drafts BEGIN SELECT RAISE(ABORT, 'injected selection failure'); END");
    }
    const response = await slotRoute.POST(request(), { params });
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /injected/);
    assert.deepEqual(savedState(), before);
    await assertCoherent("main");
  });
}

it("rejects the slower concurrent generation without replacing the winner", async (t) => {
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => { unblock = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (++calls === 1) { entered(); await blocked; }
    return provider(input);
  });
  const slower = slotRoute.POST(request(), { params });
  await started;
  const winner = await slotRoute.POST(request(), { params });
  assert.equal(winner.status, 200);
  const committed = savedState();
  unblock();
  const rejected = await slower;
  assert.equal(rejected.status, 409);
  assert.match((await rejected.json()).error, /thumbnail changed/);
  assert.deepEqual(savedState(), committed);
  await assertCoherent("main");
});

it("allows concurrent different-slot commits without dropping either cache entry", async (t) => {
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => provider(input));
  const responses = await Promise.all(["main", "body1"].map((key) => slotRoute.POST(request(), { params: Promise.resolve({ id: "1", key }) })));
  for (const response of responses) assert.equal(response.status, 200);
  for (const key of ["main", "body1"] as const) {
    assert.ok((cachedSlots().find((slot) => slot.key === key)!.candidate as StoredThumbnailCandidate).storageKey);
    await assertCoherent(key);
  }
  assert.deepEqual(cachedSlots().slice(2), previous.slice(2));
  fs.rmSync(storage.thumbnailFilePath(1, "main"));
  fs.rmSync(storage.thumbnailFilePath(1, "body1"));
  assert.equal((await cache.cleanupThumbnailState(dbMod.db())).clearedSelections, 0);
  assert.equal((await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main")).ok, true);
  const image = (await cache.collectBodyImages(dbMod.db(), 1)).find((entry) => entry.slot === "body1")!;
  assert.equal(image.path, storage.thumbnailCandidateFilePath(1, "body1", cachedSlots()[1].candidate));
});

it("upgrades a real legacy image but never overwrites a concurrent cache change", async (t) => {
  dbMod.db().exec("DELETE FROM draft_thumbnails");
  const upgraded = await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main");
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.upgradedLegacy, true);
  assert.equal(upgraded.candidate!.source, "legacy");
  dbMod.db().exec("DELETE FROM draft_thumbnails");
  const read = asyncFs.readFile;
  t.mock.method(asyncFs, "readFile", async (...args: Parameters<typeof read>) => {
    const bytes = await read(...args);
    if (String(args[0]) === storage.thumbnailFilePath(1, "main")) {
      dbMod.db().prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (1, ?)").run(JSON.stringify({ slots: previous }));
    }
    return bytes;
  });
  const stale = await cache.ensureSelectedThumbnailValid(dbMod.db(), 1, "main");
  assert.equal(stale.ok, false);
  assert.match(stale.error!, /changed during validation/);
  assert.deepEqual(cachedSlots(), previous);
});

it("keeps completed main but rejects subsequent slots after a body edit", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    if (++calls === 2) dbMod.db().exec("UPDATE drafts SET body_md = 'Changed article', revision = revision + 1 WHERE id = 1");
    return provider(input);
  });
  const response = await route.POST(request(), { params });
  const events = [];
  for await (const event of parseSSE(response.body!)) events.push(event);
  assert.equal(calls, 2);
  assert.equal(events.at(-1)?.event, "error");
  assert.deepEqual(events.filter((event) => event.event === "slot" && (event.data as SlotState).status === "done").map((event) => (event.data as SlotState).key), ["main"]);
  assert.deepEqual(cachedSlots().slice(1), previous.slice(1));
  await assertCoherent("main");
  assert.deepEqual(dbMod.db().prepare("SELECT revision, body_md FROM drafts WHERE id = 1").get(), { revision: 5, body_md: "Changed article" });
});

for (const interruption of ["abort", "edit"] as const) {
  it(`rechecks ${interruption} after asynchronous file staging for single-slot POST`, async (t) => {
    const cancellation = new AbortController();
    const before = savedState();
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => provider(input));
    const open = asyncFs.open;
    t.mock.method(asyncFs, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".tmp")) {
        const sync = handle.sync.bind(handle);
        t.mock.method(handle, "sync", async () => {
          await sync();
          if (interruption === "abort") cancellation.abort();
          else dbMod.db().exec("UPDATE drafts SET body_md = 'Edited during staging', revision = revision + 1 WHERE id = 1");
        });
      }
      return handle;
    });
    const response = await slotRoute.POST(request(cancellation.signal), { params });
    assert.equal(response.status, interruption === "abort" ? 499 : 409);
    assert.deepEqual(savedState().cache, before.cache);
    assert.deepEqual(savedState().files, before.files);
    if (interruption === "abort") assert.deepEqual(savedState().draft, before.draft);
    await assertCoherent("main");
  });
}

it("cancels upstream work when the SSE reader disconnects", async (t) => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let aborted!: () => void;
  const stopped = new Promise<void>((resolve) => { aborted = resolve; });
  const before = savedState();
  t.mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
    entered();
    await new Promise<void>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => {
        aborted();
        reject(new Error("injected provider aborted"));
      }, { once: true });
    });
    throw new Error("unreachable");
  });
  const response = await route.POST(request(), { params });
  await started;
  await response.body!.cancel();
  await stopped;
  assert.deepEqual(savedState(), before);
});
