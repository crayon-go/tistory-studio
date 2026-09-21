import { NextResponse } from "next/server";
import {
  PublishResolutionError,
  resolvePublishItem,
  type PublishResolutionOutcome,
} from "@/lib/publish-resolution";
import { getPublishBatch } from "@/lib/publish-batch";
import { db } from "@/lib/db";
import {
  apiError,
  firstUnknownField,
  isNullableString,
  positiveInteger,
  readJsonObject,
} from "@/lib/api-validation";

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ itemId: string }> }
) {
  const itemId = positiveInteger((await params).itemId);
  if (itemId === null) return apiError(400, "invalid_item_id", "itemId must be a positive integer.", "itemId");
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["outcome", "note", "url", "scheduledAt", "draftSequence"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (body.outcome !== "confirmed_scheduled" && body.outcome !== "confirmed_absent" && body.outcome !== "confirmed_draft") {
    return apiError(400, "invalid_outcome", "outcome must be confirmed_scheduled, confirmed_absent or confirmed_draft.", "outcome");
  }
  if (typeof body.note !== "string") return apiError(400, "invalid_note", "note must be a string.", "note");
  if (body.url !== undefined && !isNullableString(body.url)) {
    return apiError(400, "invalid_url", "url must be a string or null.", "url");
  }
  if (body.scheduledAt !== undefined && !isNullableString(body.scheduledAt)) {
    return apiError(400, "invalid_scheduled_at", "scheduledAt must be a string or null.", "scheduledAt");
  }
  if (body.draftSequence !== undefined && (typeof body.draftSequence !== "number" || !Number.isSafeInteger(body.draftSequence) || body.draftSequence <= 0)) {
    return apiError(400, "invalid_draft_sequence", "draftSequence must be a positive safe integer.", "draftSequence");
  }
  try {
    const result = resolvePublishItem(itemId, {
      outcome: body.outcome as PublishResolutionOutcome,
      note: body.note,
      url: body.url as string | null | undefined,
      scheduledAt: body.scheduledAt as string | null | undefined,
      draftSequence: body.draftSequence as number | undefined,
    });
    const item = db().prepare("SELECT job_id FROM publish_job_items WHERE id = ?").get(itemId) as {
      job_id: number;
    };
    return NextResponse.json({ ...result, batch: getPublishBatch(item.job_id) });
  } catch (error) {
    const status = error instanceof PublishResolutionError ? error.status : 500;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status }
    );
  }
}
