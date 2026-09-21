import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it, mock } from "node:test";
import type { SlotState } from "../src/lib/thumbnails-types";
import { validThumbnailBuffer } from "./thumbnail-test-utils";
import { parseSSE } from "../src/lib/sse";
import { buildPublishPreviewHtml } from "../src/lib/publish-plan";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThumbnailSection } from "../src/components/ThumbnailGallery";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thumbnail-cache-"));
const originalDataDir = process.env.TISTORY_DATA_DIR;
process.env.TISTORY_DATA_DIR = tmpDir;
let dbMod: typeof import("../src/lib/db");
let cache: typeof import("../src/lib/thumbnail-cache");
let route: typeof import("../src/app/api/drafts/[id]/thumbnails/route");
let slotRoute: typeof import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
let slots: SlotState[];
const body = "## First\n\nCable checks.\n\n## Middle\n\nAuthentication criteria.\n\n## Last\n\nRetain logs.";
const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden in thumbnail tests"); });

before(async () => {
  dbMod = await import("../src/lib/db");
  cache = await import("../src/lib/thumbnail-cache");
  route = await import("../src/app/api/drafts/[id]/thumbnails/route");
  slotRoute = await import("../src/app/api/drafts/[id]/thumbnails/[key]/route");
  const { validateThumbnailBuffer } = await import("../src/lib/thumbnail-quality");
  const { buildVisualBrief } = await import("../src/lib/thumbnails");
  const buffer = await validThumbnailBuffer();
  const validation = await validateThumbnailBuffer(buffer, { ocr: false });
  const conn = dbMod.db();
  slots = (["main", "body1", "body2", "outro"] as const).map((key) => {
    const brief = buildVisualBrief({ title: "Connection problem", bodyFull: body, keyword: null, category: "Test" }, key);
    return {
      key, status: "done", candidate: {
        id: key, source: "legacy", modelTag: "legacy", url: `/api/drafts/1/thumbnails/${key}`,
        ext: "jpg", contentHash: validation.sha256, validation, brief, altText: brief.altText, promptVersion: "old",
      },
    };
  });
  for (const id of [1, 2, 3, 4]) {
    conn.prepare("INSERT INTO topics (id, title, category) VALUES (?, 'Topic', 'Test')").run(id);
    conn.prepare("INSERT INTO drafts (id, topic_id, title, body_md) VALUES (?, ?, 'Connection problem', ?)").run(id, id, id === 3 ? "Short exact saved content.\n" : body);
    const dir = path.join(tmpDir, "thumbnails", String(id));
    fs.mkdirSync(dir, { recursive: true });
    for (const key of ["main", "body2", "outro"]) fs.writeFileSync(path.join(dir, `${key}.jpg`), buffer);
    if (id === 4) fs.writeFileSync(path.join(dir, "body1.jpg"), buffer);
    conn.prepare("INSERT INTO draft_thumbnails (draft_id, payload) VALUES (?, ?)").run(id, JSON.stringify({
      slots: id === 2 ? [slots[0]] : id === 4 ? slots.map((slot) => ({
        ...slot, candidate: { ...slot.candidate!, url: `/api/drafts/4/thumbnails/${slot.key}` },
      })) : slots, generatedAt: "2026-01-01T00:00:00Z",
    }));
  }
});

after(() => {
  fetchMock.mock.restore();
  dbMod?.closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.TISTORY_DATA_DIR;
  else process.env.TISTORY_DATA_DIR = originalDataDir;
});

describe("thumbnail cache and availability", () => {
  it("keeps body slot identities when an earlier image file is missing", async () => {
    const images = await cache.collectBodyImages(dbMod.db(), 1);
    assert.deepEqual(images.map((image) => image.slot), ["body2", "outro"]);
    assert.match(images[0].alt, /Middle/);
    assert.match(images[1].alt, /Last/);
    assert.deepEqual(await cache.collectBodyImages(dbMod.db(), 3), []);
  });

  it("skips changed image bytes rather than assigning cached alt to a different image", async () => {
    const changed = structuredClone(slots);
    changed[2].candidate!.contentHash = "0".repeat(64);
    dbMod.db().prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 1").run(JSON.stringify({ slots: changed }));
    try {
      assert.deepEqual((await cache.collectBodyImages(dbMod.db(), 1)).map((image) => image.slot), ["outro"]);
    } finally {
      dbMod.db().prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 1").run(JSON.stringify({ slots }));
    }
  });

  it("reads legacy main-only cache without rewriting payload or leaving missing slots pending", async () => {
    const conn = dbMod.db();
    const before = conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 2").get();
    const response = await route.GET(new Request("http://local/api/drafts/2/thumbnails"), { params: Promise.resolve({ id: "2" }) });
    const data = await response.json() as { slots: SlotState[] };
    assert.deepEqual(data.slots[0], slots[0]);
    assert.equal(data.slots.length, 4);
    for (const slot of data.slots.slice(1)) {
      assert.equal(slot.status, "failed");
      assert.equal(slot.error, "아직 생성하지 않았습니다.");
    }
    assert.deepEqual(conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 2").get(), before);
    const imageResponse = await slotRoute.GET(new Request("http://local/api/drafts/2/thumbnails/main"), { params: Promise.resolve({ id: "2", key: "main" }) });
    assert.equal(imageResponse.status, 200);
    assert.equal(imageResponse.headers.get("Content-Type"), "image/jpeg");
  });

  it("returns friendly 400 for unassigned regeneration, with no network or database writes", async () => {
    const conn = dbMod.db();
    const before = conn.prepare("SELECT * FROM drafts WHERE id = 3").get();
    const cached = conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 3").get();
    for (const key of ["body1", "body2", "outro"]) {
      const response = await slotRoute.POST(new Request(`http://local/api/drafts/3/thumbnails/${key}`, { method: "POST" }), { params: Promise.resolve({ id: "3", key }) });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /^해당 없음:/);
    }
    assert.equal(fetchMock.mock.callCount(), 0);
    assert.deepEqual(conn.prepare("SELECT * FROM drafts WHERE id = 3").get(), before);
    assert.deepEqual(conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 3").get(), cached);
    const response = await route.GET(new Request("http://local/api/drafts/3/thumbnails"), { params: Promise.resolve({ id: "3" }) });
    const data = await response.json() as { slots: SlotState[] };
    assert.deepEqual(data.slots, slots, "eligibility must not replace cached generation state");
  });

  it("settles stale pending cache states without mutating the supplied payload", () => {
    const input: SlotState[] = [{ key: "main", status: "pending" }];
    const normalized = cache.normalizeThumbnailSlots(input);
    assert.equal(normalized[0].status, "failed");
    assert.match(normalized[0].error!, /완료되지/);
    assert.equal(input[0].status, "pending");
  });

  it("keeps API candidates across long-short-reload-long and matches preview to publishing without refetching", async () => {
    const conn = dbMod.db();
    const cached = conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 4").get();
    const short = "## First\n\nCable checks.\n\n## Middle\n\nAuthentication criteria.\n";
    const readSlots = async () => {
      const response = await route.GET(new Request("http://local/api/drafts/4/thumbnails"), { params: Promise.resolve({ id: "4" }) });
      assert.equal(response.status, 200);
      return (await response.json() as { slots: SlotState[] }).slots;
    };
    const preview = (markdown: string, current: SlotState[]) => buildPublishPreviewHtml(markdown, null, {
      slots: current, selectedThumbnailKey: "main", adsenseEnabled: false,
    });
    const imageKeys = (html: string) => [...html.matchAll(/data-article-image="([^"]+)"/g)].map((match) => match[1]);
    const gallery = (markdown: string, current: SlotState[]) => renderToStaticMarkup(createElement(ThumbnailSection, {
      bodyMarkdown: markdown, slots: current, loading: false, error: null,
      onGenerate() {}, onDownload() {}, onZoom() {}, onRegenerateSlot() {},
    }));
    try {
      const initial = await readSlots();
      assert.deepEqual(imageKeys(preview(body, initial)), ["main", "body1", "body2", "outro"]);
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(short);
      const reloaded = await readSlots();
      assert.deepEqual(reloaded, initial);
      assert.deepEqual(imageKeys(preview(short, reloaded)), ["main"]);
      assert.deepEqual(await cache.collectBodyImages(conn, 4), []);
      const shortGallery = gallery(short, reloaded);
      assert.match(shortGallery, /해당 없음/);
      assert.doesNotMatch(shortGallery, /<img[^>]+thumbnails\/(?:body1|body2|outro)|animate-spin|생성 실패/);

      // Use the slots fetched while short, including before the edited body is saved.
      assert.deepEqual(imageKeys(preview(body, reloaded)), ["main", "body1", "body2", "outro"]);
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
      const published = await cache.collectBodyImages(conn, 4);
      assert.deepEqual(imageKeys(preview(body, reloaded)).slice(1), published.map((image) => image.slot));
      for (const image of published) {
        const candidate = reloaded.find((slot) => slot.key === image.slot)!.candidate!;
        assert.equal(candidate.contentHash, image.hash);
        assert.equal(candidate.altText, image.alt);
      }
      const longGallery = gallery(body, reloaded);
      assert.doesNotMatch(longGallery, /해당 없음|생성 실패/);
      for (const key of ["body1", "body2", "outro"]) assert.ok(longGallery.includes(`/thumbnails/${key}`));
      assert.deepEqual(await readSlots(), initial);
      assert.deepEqual(conn.prepare("SELECT * FROM draft_thumbnails WHERE draft_id = 4").get(), cached);
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
    }
  });

  it("does not promote failed or pending stale candidates when a short article expands", async () => {
    const conn = dbMod.db();
    const cached = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = 4").get() as { payload: string };
    try {
      for (const status of ["failed", "pending"] as const) {
        const current = JSON.parse(cached.payload).slots as SlotState[];
        current[1].status = status; // Intentionally retains its old candidate.
        const snapshot = structuredClone(current);
        conn.prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 4").run(JSON.stringify({ slots: current }));
        conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run("Short saved content.");
        const response = await route.GET(new Request("http://local/api/drafts/4/thumbnails"), { params: Promise.resolve({ id: "4" }) });
        const reloaded = (await response.json() as { slots: SlotState[] }).slots;
        const preview = buildPublishPreviewHtml(body, null, { slots: reloaded, selectedThumbnailKey: null, adsenseEnabled: false });
        assert.doesNotMatch(preview, /data-article-image="body1"/);
        assert.match(preview, /data-article-image="body2"/);
        assert.match(preview, /data-article-image="outro"/);
        conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
        assert.deepEqual((await cache.collectBodyImages(conn, 4)).map((image) => image.slot), ["body2", "outro"]);
        const gallery = renderToStaticMarkup(createElement(ThumbnailSection, {
          bodyMarkdown: body, slots: current, loading: false, error: null,
          onGenerate() {}, onDownload() {}, onZoom() {},
        }));
        assert.doesNotMatch(gallery, /<img[^>]+thumbnails\/body1/);
        assert.deepEqual(current, snapshot);
      }
    } finally {
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
      conn.prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 4").run(cached.payload);
    }
  });

  it("does not erase cached body images when regenerating only main on a short article", async () => {
    const conn = dbMod.db();
    const cached = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = 4").get() as { payload: string };
    const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
    process.env.AZURE_OPENAI_ENDPOINT = "";
    try {
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run("Short saved content.");
      const response = await slotRoute.POST(new Request("http://local/api/drafts/4/thumbnails/main", { method: "POST" }), { params: Promise.resolve({ id: "4", key: "main" }) });
      assert.equal((await response.json()).status, "failed", "disabled endpoint prevents generation");
      const updated = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = 4").get() as { payload: string };
      assert.deepEqual(JSON.parse(updated.payload).slots.slice(1), JSON.parse(cached.payload).slots.slice(1));
      assert.deepEqual(await cache.collectBodyImages(conn, 4), []);
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
      assert.deepEqual((await cache.collectBodyImages(conn, 4)).map((image) => image.slot), ["body1", "body2", "outro"]);
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      conn.prepare("UPDATE drafts SET body_md = ? WHERE id = 4").run(body);
      conn.prepare("UPDATE draft_thumbnails SET payload = ? WHERE draft_id = 4").run(cached.payload);
      if (endpoint === undefined) delete process.env.AZURE_OPENAI_ENDPOINT;
      else process.env.AZURE_OPENAI_ENDPOINT = endpoint;
    }
  });

  it("settles optional slots before main work in the default SSE flow", async () => {
    const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
    process.env.AZURE_OPENAI_ENDPOINT = "";
    const savedDraft = dbMod.db().prepare("SELECT * FROM drafts WHERE id = 3").get();
    try {
      const response = await route.POST(new Request("http://local/api/drafts/3/thumbnails", { method: "POST" }), { params: Promise.resolve({ id: "3" }) });
      const events = [];
      for await (const event of parseSSE(response.body!)) events.push(event);
      const results = events.filter((event) => event.event === "slot").map((event) => event.data as SlotState);
      assert.deepEqual(results.map((slot) => slot.key), ["body1", "body2", "outro", "main"]);
      for (const slot of results.slice(0, 3)) assert.equal(slot.error, "해당 없음: 본문 섹션이 3개 이상일 때만 삽화를 생성합니다.");
      assert.ok(results.every((slot) => slot.status !== "pending"));
      assert.equal(events.at(-1)?.event, "done");
      assert.equal(fetchMock.mock.callCount(), 0);
      assert.deepEqual(dbMod.db().prepare("SELECT * FROM drafts WHERE id = 3").get(), savedDraft);
    } finally {
      if (endpoint === undefined) delete process.env.AZURE_OPENAI_ENDPOINT;
      else process.env.AZURE_OPENAI_ENDPOINT = endpoint;
    }
  });
});
