import fs from "node:fs/promises";
import { dataDir } from "./db";
import { validateThumbnailBuffer } from "./thumbnail-quality";
import type { SlotKey } from "./thumbnails-types";
import { runtimeJoin } from "./runtime-path";

const THUMBNAIL_DIR = runtimeJoin(dataDir(), "thumbnails");

export function thumbnailRootDir(): string {
  return THUMBNAIL_DIR;
}

export async function ensureThumbnailDir(draftId: number): Promise<string> {
  const dir = runtimeJoin(THUMBNAIL_DIR, String(draftId));
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export function thumbnailFilePath(draftId: number, key: SlotKey): string {
  return runtimeJoin(THUMBNAIL_DIR, String(draftId), `${key}.jpg`);
}

export function thumbnailUrl(draftId: number, key: SlotKey, contentHash?: string): string {
  const base = `/api/drafts/${draftId}/thumbnails/${key}`;
  return contentHash ? `${base}?v=${contentHash.slice(0, 16)}` : base;
}

export async function persistThumbnailAtomically(
  draftId: number,
  key: SlotKey,
  buffer: Buffer,
  expectedHash?: string
): Promise<string> {
  const dir = await ensureThumbnailDir(draftId);
  const target = thumbnailFilePath(draftId, key);
  const temp = runtimeJoin(dir, `.${key}.${process.pid}.${Date.now()}.tmp`);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(temp, "wx", 0o600);
    await handle.writeFile(buffer);
    const written = await fs.readFile(temp);
    const validation = await validateThumbnailBuffer(written, { ocr: false });
    if (expectedHash && validation.sha256 !== expectedHash) {
      throw new Error("thumbnail changed during persistence");
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(temp, target);
    const directory = await fs.open(dir, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    return target;
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function deleteThumbnailDir(draftId: number): Promise<void> {
  await fs.rm(runtimeJoin(THUMBNAIL_DIR, String(draftId)), {
    recursive: true,
    force: true,
  });
}
