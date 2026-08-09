import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { after, before, describe, it } from "node:test";
import {
  THUMBNAIL_HEIGHT,
  THUMBNAIL_WIDTH,
  validateThumbnailBuffer,
} from "../src/lib/thumbnail-quality";
import { validThumbnailBuffer } from "./thumbnail-test-utils";

const tmpDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "thumbnail-quality-"));
process.env.TISTORY_DATA_DIR = tmpDir;
let storage: typeof import("../src/lib/thumbnail-storage");

before(async () => {
  storage = await import("../src/lib/thumbnail-storage");
});

after(async () => fs.rm(tmpDir, { recursive: true, force: true }));

describe("thumbnail quality", () => {
  it("validates decoded JPEG pixels and returns deterministic metadata", async () => {
    const buffer = await validThumbnailBuffer();
    const first = await validateThumbnailBuffer(buffer, { ocr: false });
    const second = await validateThumbnailBuffer(buffer, { ocr: false });
    assert.equal(first.format, "jpeg");
    assert.equal(first.width, THUMBNAIL_WIDTH);
    assert.equal(first.height, THUMBNAIL_HEIGHT);
    assert.equal(first.sha256, second.sha256);
    assert.ok(first.entropy > 2.5);
    assert.ok(first.variance > 80);
  });

  it("rejects corruption, dimensions, and blank images", async () => {
    await assert.rejects(() => validateThumbnailBuffer(Buffer.from("not jpeg"), { ocr: false }));
    const wrongSize = await sharp({
      create: { width: 1024, height: 1024, channels: 3, background: "#777777" },
    }).jpeg().toBuffer();
    await assert.rejects(() => validateThumbnailBuffer(wrongSize, { ocr: false }), /file size|dimensions/);
    const blank = await sharp({
      create: { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT, channels: 3, background: "#777777" },
    }).jpeg({ quality: 100 }).toBuffer();
    const paddedBlank = Buffer.concat([blank, Buffer.alloc(Math.max(0, 50_000 - blank.length), 0)]);
    await assert.rejects(() => validateThumbnailBuffer(paddedBlank, { ocr: false }), /variance|decode/);
  });

  it("persists atomically and versions URLs by content hash", async () => {
    const buffer = await validThumbnailBuffer();
    const validation = await validateThumbnailBuffer(buffer, { ocr: false });
    const file = await storage.persistThumbnailAtomically(1, "main", buffer, validation.sha256);
    assert.deepEqual(await fs.readFile(file), buffer);
    assert.match(storage.thumbnailUrl(1, "main", validation.sha256), /\?v=[a-f0-9]{16}$/);
    await assert.rejects(
      () => storage.persistThumbnailAtomically(1, "main", buffer, "0".repeat(64)),
      /changed/
    );
  });
});
