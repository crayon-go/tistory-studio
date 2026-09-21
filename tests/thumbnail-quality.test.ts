import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { after, before, describe, it } from "node:test";
import {
  THUMBNAIL_HEIGHT,
  THUMBNAIL_MIN_BYTES,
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

function padJpeg(buffer: Buffer): Buffer {
  return Buffer.concat([buffer, Buffer.alloc(Math.max(0, THUMBNAIL_MIN_BYTES - buffer.length))]);
}

async function svgJpeg(content: string): Promise<Buffer> {
  return padJpeg(await sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="1536" height="1024">
      <rect width="1536" height="1024" fill="white"/>${content}</svg>`
  )).jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer());
}

describe("thumbnail quality", () => {
  it("validates decoded JPEG pixels and returns deterministic metadata", async () => {
    const buffer = await validThumbnailBuffer();
    const first = await validateThumbnailBuffer(buffer, { ocr: false });
    const second = await validateThumbnailBuffer(buffer, { ocr: false });
    assert.equal(first.format, "jpeg");
    assert.equal(first.width, THUMBNAIL_WIDTH);
    assert.equal(first.height, THUMBNAIL_HEIGHT);
    assert.equal(first.validatorVersion, "thumbnail-validator-v2");
    assert.equal(first.sha256, second.sha256);
    assert.ok(first.entropy > 2.5);
    assert.ok(first.variance > 80);
  });

  it("accepts a clear three-shape flat diagram despite low entropy", async () => {
    const buffer = await svgJpeg(`
      <rect x="180" y="300" width="260" height="260" fill="#164a70"/>
      <circle cx="768" cy="430" r="145" fill="#cf6528"/>
      <path d="M1100 560 L1250 280 L1400 560 Z" fill="#327653"/>`);
    const result = await validateThumbnailBuffer(buffer, { ocr: false });
    assert.ok(Number.isFinite(result.entropy) && result.entropy < 2.5);
    assert.ok(result.variance >= 80);
    assert.equal(result.validatorVersion, "thumbnail-validator-v2");
  });

  it("rejects padded white canvases with or without bottom-only branding", async () => {
    for (const content of ["", `
      <rect x="940" y="916" width="500" height="76" fill="#222"/>
      <text x="970" y="970" font-size="48" fill="white">Daily AI Lab</text>`]) {
      const buffer = await svgJpeg(content);
      assert.ok(buffer.length >= THUMBNAIL_MIN_BYTES);
      await assert.rejects(() => validateThumbnailBuffer(buffer, { ocr: false }), /low-variance/);
    }
  });

  it("excludes footer pixels from persisted entropy and variance", async () => {
    const content = `<rect x="250" y="250" width="600" height="400" fill="#222"/>`;
    const plain = await validateThumbnailBuffer(await svgJpeg(content), { ocr: false });
    const branded = await validateThumbnailBuffer(await svgJpeg(`${content}
      <rect x="0" y="920" width="1536" height="104" fill="black"/>`), { ocr: false });
    assert.equal(plain.entropy, branded.entropy);
    assert.equal(plain.variance, branded.variance);
  });

  it("rejects a high-contrast mark occupying less than 3% of the content", async () => {
    const buffer = await svgJpeg(`<rect x="600" y="400" width="100" height="100" fill="black"/>`);
    await assert.rejects(() => validateThumbnailBuffer(buffer, { ocr: false }), /low-entropy/);
  });

  it("rejects near-uniform noise and low-entropy contrast below 25", async () => {
    const pixels = Buffer.alloc(THUMBNAIL_WIDTH * THUMBNAIL_HEIGHT);
    let seed = 42;
    for (let i = 0; i < pixels.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pixels[i] = 120 + seed % 17;
    }
    const noise = padJpeg(await sharp(pixels, {
      raw: { width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT, channels: 1 },
    }).jpeg({ quality: 100 }).toBuffer());
    await assert.rejects(() => validateThumbnailBuffer(noise, { ocr: false }), /low-variance/);

    // Variance exceeds 80, but neither half contrasts by the required 25 luminance levels.
    const lowContrast = await svgJpeg(`
      <rect width="1536" height="1024" fill="#808080"/>
      <rect width="768" height="1024" fill="#989898"/>`);
    await assert.rejects(() => validateThumbnailBuffer(lowContrast, { ocr: false }), /low-entropy/);
  });

  it("normalizes grayscale and CMYK JPEGs to RGB before sampling", async () => {
    const original = await svgJpeg(`<rect x="250" y="250" width="600" height="400" fill="#222"/>`);
    for (const space of ["b-w", "cmyk"]) {
      const buffer = padJpeg(await sharp(original).toColourspace(space).jpeg({ quality: 100 }).toBuffer());
      assert.equal((await sharp(buffer).metadata()).channels, space === "b-w" ? 1 : 4);
      const result = await validateThumbnailBuffer(buffer, { ocr: false });
      assert.ok(Number.isFinite(result.entropy) && result.entropy < 2.5);
      assert.ok(result.variance >= 80);
    }
  });

  it("retains file size, format, dimensions, and orientation guards", async () => {
    await assert.rejects(() => validateThumbnailBuffer(Buffer.alloc(5_000_001), { ocr: false }), /file size/);
    await assert.rejects(() => validateThumbnailBuffer(Buffer.alloc(THUMBNAIL_MIN_BYTES), { ocr: false }), /decode/);
    const original = await validThumbnailBuffer();
    const png = await sharp(original).png().toBuffer();
    await assert.rejects(() => validateThumbnailBuffer(png, { ocr: false }), /invalid format/);
    const resized = padJpeg(await sharp(original).resize(1024, 1024).jpeg().toBuffer());
    await assert.rejects(() => validateThumbnailBuffer(resized, { ocr: false }), /invalid dimensions/);
    const rotated = padJpeg(await sharp(original).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    await assert.rejects(() => validateThumbnailBuffer(rotated, { ocr: false }), /invalid orientation/);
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
