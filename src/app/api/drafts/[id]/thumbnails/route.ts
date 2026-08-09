import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { inheritDraftContentAudit } from "@/lib/content-audit-store";
import { parseEvidenceBundle } from "@/lib/content-policy";
import {
  generateAllThumbnailsStreaming,
  SLOT_DEFINITIONS,
  type GeneratedThumbnailCandidate,
  type SlotKey,
} from "@/lib/thumbnails";
import { sseController, SSE_HEADERS } from "@/lib/sse";
import { PRIMARY_SLOT, type ThumbnailCandidate } from "@/lib/thumbnails-types";
import {
  deleteThumbnailDir,
  persistThumbnailAtomically,
  thumbnailUrl,
} from "@/lib/thumbnail-storage";

// gpt-image-2(최대 10분) 실패 시 gpt-image-1.5(최대 2분)로 순차 폴백 → 최악 12분.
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
    .prepare("SELECT payload, generated_at FROM draft_thumbnails WHERE draft_id = ?")
    .get(Number(id)) as { payload: string; generated_at: string } | undefined;
  if (!row) return NextResponse.json({ slots: null });
  try {
    const parsed = JSON.parse(row.payload) as CachedPayload;
    if (hasLegacyInlineImages(parsed)) return NextResponse.json({ slots: null });
    // 구버전 다중 슬롯(azure15-*/azure2-*/gradient-*) 캐시는 "main" 슬롯이 없음 → 무시하고 재생성 유도.
    if (!parsed.slots.some((s) => s.key === "main")) {
      return NextResponse.json({ slots: null });
    }
    return NextResponse.json({ slots: parsed.slots, generatedAt: row.generated_at });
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
  const draft = conn
    .prepare(
      `SELECT d.title, d.body_md, d.tistory_category, t.keyword, t.category as topic_category,
              a.evidence_bundle
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_content_audits a
         ON a.draft_id = d.id AND a.draft_revision = d.revision
       WHERE d.id = ?`
    )
    .get(Number(id)) as
    | {
        title: string;
        body_md: string;
        tistory_category: string | null;
        keyword: string | null;
        topic_category: string;
        evidence_bundle: string | null;
      }
    | undefined;

  if (!draft) {
    return new Response(
      `event: error\ndata: ${JSON.stringify({ message: "draft not found" })}\n\n`,
      { status: 404, headers: { "Content-Type": "text/event-stream" } }
    );
  }

  const ctx = {
    title: draft.title,
    keyword: draft.keyword,
    category: draft.topic_category,
    bodySummary: (draft.body_md ?? "").slice(0, 500),
    bodyFull: draft.body_md ?? "",
    evidence: parseEvidenceBundle(draft.evidence_bundle)?.entries.map((entry) => entry.fact) ?? [],
  };

  // 초기 슬롯 상태 — 모두 pending
  const slotsState: SlotState[] = SLOT_DEFINITIONS.map((s) => ({
    key: s.key,
    status: "pending" as const,
  }));

  const stream = new ReadableStream({
    async start(controller) {
      const { send, close } = sseController(controller);
      let aborted = false;
      const onAbort = () => {
        aborted = true;
        close();
      };
      req.signal.addEventListener("abort", onAbort);

      // 1. 초기 상태 (메인 슬롯 정의 + pending 표시)
      send("init", {
        slots: SLOT_DEFINITIONS.map((s) => ({
          key: s.key,
          modelTag: s.modelTag,
        })),
      });

      try {
        for await (const result of generateAllThumbnailsStreaming(ctx, req.signal)) {
          if (aborted) break;
          const candidate = result.candidate
            ? await persistCandidate(Number(id), result.key, result.candidate)
            : undefined;
          if (aborted) break;
          // 메모리 상태 업데이트
          const idx = slotsState.findIndex((s) => s.key === result.key);
          if (idx >= 0) {
            slotsState[idx] = {
              key: result.key,
              status: result.status,
              candidate,
              error: result.error,
            };
          }
          // 대표 썸네일은 main 슬롯만. 본문 삽화(body1/body2/outro)가 성공했다고
          // selected_thumbnail_key를 덮어쓰면 발행 검증(ensureSelectedThumbnailValid)이
          // "unsupported thumbnail key"로 거부한다.
          let revision: number | null = null;
          if (result.key === PRIMARY_SLOT && result.status === "done" && candidate) {
            revision = conn.transaction(() => {
              const updated = conn
                .prepare(
                  `UPDATE drafts
                   SET selected_thumbnail_key = ?, revision = revision + 1, updated_at = datetime('now')
                   WHERE id = ? RETURNING revision`
                )
                .get(result.key, Number(id)) as { revision: number } | undefined;
              const next = updated?.revision ?? null;
              if (next !== null) inheritDraftContentAudit(conn, Number(id), next - 1, next);
              return next;
            })();
          }
          // 클라이언트로 푸시
          send("slot", {
            key: result.key,
            status: result.status,
            candidate: candidate ?? null,
            error: result.error ?? null,
            revision,
          });
        }
        if (!aborted) send("done", {});
      } catch (err) {
        if (!aborted) {
          send("error", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        // 결과 캐시 저장 (성공한 것만 의미 있지만 실패도 같이 저장 → 재방문 시 빨간 표시도 유지)
        if (!aborted) {
          const payload: CachedPayload = {
            slots: slotsState,
            generatedAt: new Date().toISOString(),
          };
          conn
            .prepare(
              `INSERT INTO draft_thumbnails (draft_id, payload, generated_at)
               VALUES (?, ?, datetime('now'))
               ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = datetime('now')`
            )
            .run(Number(id), JSON.stringify(payload));
        }
        close();
      }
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
