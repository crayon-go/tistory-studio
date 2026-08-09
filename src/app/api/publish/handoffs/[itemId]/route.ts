import { NextResponse } from "next/server";
import {
  completePublishHandoff,
  PublishHandoffError,
  type PublishHandoffOutcome,
} from "@/lib/publish-handoff";
import { listPublishHandoffs } from "@/lib/publish-batch";
import {
  apiError,
  firstUnknownField,
  isNullableString,
  positiveInteger,
  readJsonObject,
} from "@/lib/api-validation";

// 사람이 티스토리 임시저장 글을 직접 발행(또는 폐기)한 결과를 반영한다.
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ itemId: string }> }
) {
  const itemId = positiveInteger((await params).itemId);
  if (itemId === null) {
    return apiError(400, "invalid_item_id", "itemId must be a positive integer.", "itemId");
  }
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["outcome", "scheduledAt", "url", "note"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (body.outcome !== "published" && body.outcome !== "discarded") {
    return apiError(400, "invalid_outcome", "outcome must be published or discarded.", "outcome");
  }
  for (const field of ["scheduledAt", "url", "note"] as const) {
    if (body[field] !== undefined && !isNullableString(body[field])) {
      return apiError(400, `invalid_${field}`, `${field} must be a string or null.`, field);
    }
  }

  try {
    const result = completePublishHandoff(itemId, {
      outcome: body.outcome as PublishHandoffOutcome,
      scheduledAt: body.scheduledAt as string | null | undefined,
      url: body.url as string | null | undefined,
      note: body.note as string | null | undefined,
    });
    const remaining = listPublishHandoffs();
    return NextResponse.json({ ...result, total: remaining.length, items: remaining });
  } catch (error) {
    const status = error instanceof PublishHandoffError ? error.status : 500;
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status }
    );
  }
}
