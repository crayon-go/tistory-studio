import fs from "node:fs/promises";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { thumbnailCandidateFilePath } from "@/lib/thumbnail-storage";
import {
  generateOneSlot,
  isThumbnailSlotAvailable,
  UNAVAILABLE_THUMBNAIL_MESSAGE,
} from "@/lib/thumbnails";
import {
  SLOT_DEFAULTS,
  type SlotKey,
  type SlotState,
} from "@/lib/thumbnails-types";
import { commitThumbnailResult, readThumbnailGenerationSnapshot, ThumbnailConflictError } from "@/lib/thumbnail-cache";

const SLOT_KEYS = new Set<string>(SLOT_DEFAULTS.map((slot) => slot.key));

// gpt-image-2.5 실패 시 gpt-image-1.5로 순차 폴백 → 최악 12분.
export const maxDuration = 780;

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string; key: string }> }
) {
  const { id, key } = await params;
  const draftId = Number(id);
  if (!Number.isFinite(draftId) || !SLOT_KEYS.has(key)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  try {
    const row = db().prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draftId) as
      { payload: string } | undefined;
    const candidate = row ? (JSON.parse(row.payload) as CachedPayload).slots.find((slot) => slot.key === key)?.candidate : undefined;
    const version = new URL(req.url).searchParams.get("v");
    if (version && candidate && version !== candidate.contentHash.slice(0, 16)) {
      return NextResponse.json({ error: "thumbnail changed" }, { status: 404 });
    }
    const file = await fs.readFile(thumbnailCandidateFilePath(draftId, key as SlotKey, candidate));
    return new Response(file, {
      headers: {
        "Content-Type": "image/jpeg",
        "Cache-Control": "private, no-cache, max-age=0, must-revalidate",
      },
    });
  } catch {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
}

interface CachedPayload {
  slots: SlotState[];
  generatedAt: string;
}

// 한 슬롯만 재생성. 검수 페이지의 실패 슬롯 옆 "재생성" 버튼이 호출.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; key: string }> }
) {
  const { id, key } = await params;
  const draftId = Number(id);
  if (!Number.isFinite(draftId) || !SLOT_KEYS.has(key)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const slotKey = key as SlotKey;

  const conn = db();
  const snapshot = readThumbnailGenerationSnapshot(conn, draftId);

  if (!snapshot) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }
  if (!isThumbnailSlotAvailable(snapshot.context.bodyFull, slotKey)) {
    return NextResponse.json({ error: UNAVAILABLE_THUMBNAIL_MESSAGE }, { status: 400 });
  }

  try {
    req.signal.throwIfAborted();
    const result = await generateOneSlot(slotKey, snapshot.context, req.signal);
    return NextResponse.json(await commitThumbnailResult(conn, draftId, snapshot, result, req.signal));
  } catch (error) {
    return NextResponse.json({
      key: slotKey, status: "failed", candidate: null,
      error: error instanceof Error ? error.message : String(error), baseRevision: null, revision: null,
    }, { status: req.signal.aborted ? 499 : error instanceof ThumbnailConflictError ? 409 : 500 });
  }
}
