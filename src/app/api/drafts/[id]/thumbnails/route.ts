import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { inheritDraftContentAudit } from "@/lib/content-audit-store";
import {
  generateAllThumbnailsStreaming,
  isThumbnailSlotAvailable,
  UNAVAILABLE_THUMBNAIL_MESSAGE,
  SLOT_DEFINITIONS,
  type SlotKey,
} from "@/lib/thumbnails";
import { sseController, SSE_HEADERS } from "@/lib/sse";
import type { ThumbnailCandidate } from "@/lib/thumbnails-types";
import { commitThumbnailResult, normalizeThumbnailSlots, readThumbnailGenerationSnapshot } from "@/lib/thumbnail-cache";
import { deleteThumbnailDir } from "@/lib/thumbnail-storage";

// gpt-image-2.5(최대 10분) 실패 시 gpt-image-1.5(최대 2분)로 순차 폴백 → 최악 12분.
export const maxDuration = 780;

interface SlotState {
  key: SlotKey;
  status: "pending" | "done" | "failed";
  candidate?: ThumbnailCandidate;
  error?: string;
}

interface CachedPayload {
  slots: SlotState[];
  generatedAt: string;
}

// ===== GET — 캐시 조회 =====
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const row = db()
    .prepare(`SELECT dt.payload, dt.generated_at FROM draft_thumbnails dt
      JOIN drafts d ON d.id = dt.draft_id WHERE dt.draft_id = ?`)
    .get(Number(id)) as { payload: string; generated_at: string } | undefined;
  if (!row) return NextResponse.json({ slots: null });
  try {
    const parsed = JSON.parse(row.payload) as CachedPayload;
    if (hasLegacyInlineImages(parsed)) return NextResponse.json({ slots: null });
    // 구버전 다중 슬롯(azure15-*/azure2-*/gradient-*) 캐시는 "main" 슬롯이 없음 → 무시하고 재생성 유도.
    if (!parsed.slots.some((s) => s.key === "main")) {
      return NextResponse.json({ slots: null });
    }
    return NextResponse.json({
      slots: normalizeThumbnailSlots(parsed.slots),
      generatedAt: row.generated_at,
    });
  } catch {
    return NextResponse.json({ slots: null });
  }
}

function hasLegacyInlineImages(payload: CachedPayload): boolean {
  return payload.slots.some((slot) => {
    const candidate = slot.candidate as (ThumbnailCandidate & { dataUrl?: string }) | undefined;
    return Boolean(candidate?.dataUrl && !candidate.url);
  });
}

// ===== POST — SSE 스트림 (슬롯 단위로 점진 노출) =====
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const conn = db();
  const snapshot = readThumbnailGenerationSnapshot(conn, Number(id));

  if (!snapshot) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: "draft not found" })}\n\n`,
      { status: 404, headers: { "Content-Type": "text/event-stream" } }
    );
  }

  const ctx = snapshot.context;

  const slotsState: SlotState[] = SLOT_DEFINITIONS.map(({ key }) =>
    isThumbnailSlotAvailable(ctx.bodyFull, key)
      ? { key, status: "pending" }
      : { key, status: "failed", error: UNAVAILABLE_THUMBNAIL_MESSAGE }
  );

  const cancellation = new AbortController();
  const stream = new ReadableStream({
    async start(controller) {
      const { send, close } = sseController(controller);
      const onAbort = () => {
        cancellation.abort();
        close();
      };
      req.signal.addEventListener("abort", onAbort);
      if (req.signal.aborted) onAbort();

      // 상태를 지원하는 클라이언트와 기존 init/slot 소비자 모두 지원한다.
      send("init", {
        slots: SLOT_DEFINITIONS.map((s) => ({
          ...slotsState.find((slot) => slot.key === s.key),
          key: s.key,
          modelTag: s.modelTag,
        })),
      });

      try {
        for await (const result of generateAllThumbnailsStreaming(ctx, cancellation.signal)) {
          if (cancellation.signal.aborted) break;
          const committed = await commitThumbnailResult(conn, Number(id), snapshot, result, cancellation.signal);
          // 메모리 상태 업데이트
          const idx = slotsState.findIndex((s) => s.key === result.key);
          if (idx >= 0) {
            slotsState[idx] = {
              key: result.key,
              status: result.status,
              candidate: committed.candidate ?? undefined,
              error: result.error,
            };
          }
          // Both the immutable file and its cache pointer are durable before success.
          send("slot", committed);
        }
        if (!cancellation.signal.aborted) send("done", {});
      } catch (err) {
        if (!cancellation.signal.aborted) {
          for (const slot of slotsState) {
            if (slot.status !== "pending") continue;
            slot.status = "failed";
            slot.error = "생성이 완료되지 않았습니다. 다시 생성해 주세요.";
            send("slot", { ...slot, baseRevision: null, revision: null });
          }
          send("error", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        close();
      }
    },
    cancel() {
      cancellation.abort();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const draftId = Number(id);
  const conn = db();
  conn.transaction(() => {
    const before = conn.prepare("SELECT revision FROM drafts WHERE id = ?").get(draftId) as
      | { revision: number }
      | undefined;
    conn.prepare("DELETE FROM draft_thumbnails WHERE draft_id = ?").run(draftId);
    const cleared = conn.prepare(
      `UPDATE drafts SET selected_thumbnail_key = NULL,
              revision = revision + 1, updated_at = datetime('now')
       WHERE id = ? AND selected_thumbnail_key IS NOT NULL`
    ).run(draftId);
    if (before && cleared.changes === 1) {
      inheritDraftContentAudit(conn, draftId, before.revision, before.revision + 1);
    }
  })();
  await deleteThumbnailDir(draftId);
  return NextResponse.json({ ok: true });
}
