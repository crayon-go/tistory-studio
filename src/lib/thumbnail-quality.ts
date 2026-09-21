import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import sharp, { type Metadata } from "sharp";
import type { ThumbnailValidation } from "./thumbnails-types";

export const THUMBNAIL_VALIDATOR_VERSION = "thumbnail-validator-v2";
export const THUMBNAIL_WIDTH = 1536;
export const THUMBNAIL_HEIGHT = 1024;
export const THUMBNAIL_MIN_BYTES = 50_000;
export const THUMBNAIL_MAX_BYTES = 5_000_000;
const MIN_ENTROPY = 2.5;
const MIN_VARIANCE = 80;
const MIN_FOREGROUND_CONTRAST = 25;
const MIN_FOREGROUND_AREA = 0.03;
const MAX_OCR_CHARS = 24;

export class ThumbnailValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThumbnailValidationError";
  }
}

export async function validateThumbnailBuffer(
  buffer: Buffer,
  options: { ocr?: boolean } = {}
): Promise<ThumbnailValidation> {
  if (buffer.length < THUMBNAIL_MIN_BYTES || buffer.length > THUMBNAIL_MAX_BYTES) {
    throw new ThumbnailValidationError(
      `invalid file size: ${buffer.length} bytes (expected ${THUMBNAIL_MIN_BYTES}-${THUMBNAIL_MAX_BYTES})`
    );
  }

  let metadata: Metadata;
  let pixels: Buffer;
  try {
    const image = sharp(buffer, { failOn: "error" });
    metadata = await image.metadata();
    pixels = await image
      .clone()
      // Exclude the bottom 12% before resampling so branding cannot rescue a blank canvas.
      .extract({ left: 0, top: 0, width: metadata.width!, height: Math.floor(metadata.height! * 0.88) })
      .resize(256, 150, { fit: "fill" })
      .toColourspace("srgb")
      .removeAlpha()
      .raw()
      .toBuffer();
  } catch (error) {
    throw new ThumbnailValidationError(
      `image decode failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  if (metadata.format !== "jpeg") {
    throw new ThumbnailValidationError(`invalid format: ${metadata.format ?? "unknown"}`);
  }
  if (metadata.width !== THUMBNAIL_WIDTH || metadata.height !== THUMBNAIL_HEIGHT) {
    throw new ThumbnailValidationError(
      `invalid dimensions: ${metadata.width ?? 0}x${metadata.height ?? 0}`
    );
  }
  const orientation = metadata.orientation ?? 1;
  if (orientation !== 1) {
    throw new ThumbnailValidationError(`invalid orientation: ${orientation}`);
  }

  const histogram = new Uint32Array(256);
  let sum = 0;
  let sumSquares = 0;
  const samples = Math.floor(pixels.length / 3);
  for (let i = 0; i < pixels.length; i += 3) {
    const luminance = Math.round(0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2]);
    histogram[luminance]++;
    sum += luminance;
    sumSquares += luminance * luminance;
  }
  const mean = sum / samples;
  const variance = sumSquares / samples - mean * mean;
  let entropy = 0;
  let background = 0;
  for (let luminance = 1; luminance < histogram.length; luminance++) {
    if (histogram[luminance] > histogram[background]) background = luminance;
  }
  let foreground = 0;
  for (let luminance = 0; luminance < histogram.length; luminance++) {
    const count = histogram[luminance];
    if (count === 0) continue;
    const probability = count / samples;
    entropy -= probability * Math.log2(probability);
    if (Math.abs(luminance - background) >= MIN_FOREGROUND_CONTRAST) foreground += count;
  }
  if (!Number.isFinite(variance) || variance < MIN_VARIANCE) {
    throw new ThumbnailValidationError(`blank/low-variance image: ${variance.toFixed(2)}`);
  }
  // Few-color diagrams have low entropy but still contain substantial contrasting foreground.
  if (!Number.isFinite(entropy) || (entropy < MIN_ENTROPY && foreground / samples < MIN_FOREGROUND_AREA)) {
    throw new ThumbnailValidationError(`blank/low-entropy image: ${entropy.toFixed(2)}`);
  }

  const ocr = options.ocr === false
    ? { available: false, passed: true }
    : await optionalOcr(buffer);
  if (ocr.available && !ocr.passed) {
    throw new ThumbnailValidationError(`generated text detected by OCR: ${ocr.text?.slice(0, 120)}`);
  }

  return {
    passed: true,
    validatedAt: new Date().toISOString(),
    validatorVersion: THUMBNAIL_VALIDATOR_VERSION,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    format: "jpeg",
    width: THUMBNAIL_WIDTH,
    height: THUMBNAIL_HEIGHT,
    orientation: 1,
    bytes: buffer.length,
    entropy: Number(entropy.toFixed(4)),
    variance: Number(variance.toFixed(2)),
    ocr,
  };
}

let tesseractAvailable: boolean | undefined;

async function optionalOcr(buffer: Buffer): Promise<ThumbnailValidation["ocr"]> {
  if (tesseractAvailable === undefined) {
    const probe = spawnSync("tesseract", ["--version"], { stdio: "ignore", timeout: 2_000 });
    tesseractAvailable = probe.status === 0;
  }
  if (!tesseractAvailable) return { available: false, passed: true };

  try {
    const text = await runTesseract(buffer);
    const meaningful = text
      .replace(/Daily\s+AI\s+Lab/gi, "")
      .replace(/[^\p{L}\p{N}]/gu, "")
      .trim();
    return {
      available: true,
      passed: meaningful.length <= MAX_OCR_CHARS,
      text: text.replace(/\s+/g, " ").trim().slice(0, 500),
    };
  } catch (error) {
    return {
      available: false,
      passed: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function runTesseract(buffer: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("tesseract", ["stdin", "stdout", "-l", "eng", "--psm", "11"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(new Error(`tesseract failed (${signal ?? code})`));
    });
    child.stdin.end(buffer);
  });
}
