import fs from "node:fs/promises";
import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { inheritDraftContentAudit } from "@/lib/content-audit-store";
import { parseEvidenceBundle } from "@/lib/content-policy";
import {
  persistThumbnailAtomically,
  thumbnailFilePath,
  thumbnailUrl,
} from "@/lib/thumbnail-storage";
import {
  generateOneSlot,
  isThumbnailSlotAvailable,
  UNAVAILABLE_THUMBNAIL_MESSAGE,
  type GeneratedThumbnailCandidate,
} from "@/lib/thumbnails";
import {
  PRIMARY_SLOT,
  SLOT_DEFAULTS,
  type SlotKey,
  type SlotState,
  type ThumbnailCandidate,
} from "@/lib/thumbnails-types";
import { normalizeThumbnailSlots } from "@/lib/thumbnail-cache";

const SLOT_KEYS = new Set<string>(SLOT_DEFAULTS.map((slot) => slot.key));

// gpt-image-2.5 실패 시 gpt-image-1.5로 순차 폴백 → 최악 12분.
export const maxDuration = 780;

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; key: string }> }
) {
  const { id, key } = await params;
  const draftId = Number(id);
  if (!Number.isFinite(draftId) || !SLOT_KEYS.has(key)) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  try {
    const file = await fs.readFile(thumbnailFilePath(draftId, key as SlotKey));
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
  const draft = conn
    .prepare(
      `SELECT d.title, d.body_md, t.keyword, t.category as topic_category,
              a.evidence_bundle
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_content_audits a
         ON a.draft_id = d.id AND a.draft_revision = d.revision
       WHERE d.id = ?`
    )
    .get(draftId) as
    | {
        title: string;
        body_md: string;
        keyword: string | null;
        topic_category: string;
        evidence_bundle: string | null;
      }
    | undefined;

  if (!draft) {
    return NextResponse.json({ error: "draft not found" }, { status: 404 });
  }
  if (!isThumbnailSlotAvailable(draft.body_md ?? "", slotKey)) {
    return NextResponse.json({ error: UNAVAILABLE_THUMBNAIL_MESSAGE }, { status: 400 });
  }

  const result = await generateOneSlot(
    slotKey,
    {
      title: draft.title,
      keyword: draft.keyword,
      category: draft.topic_category,
      bodyFull: draft.body_md ?? "",
      evidence: parseEvidenceBundle(draft.evidence_bundle)?.entries
        .filter((entry) => entry.type === "OFFICIAL_SOURCE" && entry.sourceUrl)
        .map((entry) => `${entry.source}: ${entry.fact}`) ?? [],
    },
    req.signal
  );

  let candidate: ThumbnailCandidate | undefined;
  if (result.candidate) {
    candidate = await persistCandidate(draftId, slotKey, result.candidate);
  }

  // 캐시 갱신 — 해당 슬롯만 교체.
  const cacheRow = conn
    .prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?")
    .get(draftId) as { payload: string } | undefined;
  const existing: CachedPayload = cacheRow
    ? (JSON.parse(cacheRow.payload) as CachedPayload)
    : {
        slots: [],
        generatedAt: new Date().toISOString(),
      };
  existing.slots = normalizeThumbnailSlots(existing.slots);

  const idx = existing.slots.findIndex((s) => s.key === slotKey);
  const updatedSlot: SlotState = {
    key: slotKey,
    status: result.status,
    candidate,
    error: result.error,
  };
  if (idx >= 0) existing.slots[idx] = updatedSlot;
  else existing.slots.push(updatedSlot);
  existing.generatedAt = new Date().toISOString();

  conn
    .prepare(
      `INSERT INTO draft_thumbnails (draft_id, payload, generated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = datetime('now')`
    )
    .run(draftId, JSON.stringify(existing));

  // 대표 썸네일 지정은 main 슬롯 재생성일 때만. 삽화 슬롯(body1/body2/outro)을
  // 재생성했다고 selected_thumbnail_key를 바꾸면 발행 검증이 거부한다.
  let revision: number | null = null;
  if (slotKey === PRIMARY_SLOT && result.status === "done" && candidate) {
    revision = conn.transaction(() => {
      const updated = conn
        .prepare(
          `UPDATE drafts
           SET selected_thumbnail_key = ?, revision = revision + 1, updated_at = datetime('now')
           WHERE id = ? RETURNING revision`
        )
        .get(slotKey, draftId) as { revision: number } | undefined;
      const next = updated?.revision ?? null;
      if (next !== null) inheritDraftContentAudit(conn, draftId, next - 1, next);
      return next;
    })();
  }

  return NextResponse.json({
    key: slotKey,
    status: result.status,
    candidate: candidate ?? null,
    error: result.error ?? null,
    revision,
  });
}

async function persistCandidate(
  draftId: number,
  key: SlotKey,
  candidate: GeneratedThumbnailCandidate
): Promise<ThumbnailCandidate> {
  await persistThumbnailAtomically(draftId, key, candidate.buffer, candidate.contentHash);
  const { buffer: _buffer, ...rest } = candidate;
  void _buffer;
  return {
    ...rest,
    url: thumbnailUrl(draftId, key, candidate.contentHash),
    ext: "jpg",
  };
}
