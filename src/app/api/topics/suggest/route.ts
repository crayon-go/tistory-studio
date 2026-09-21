import { NextResponse } from "next/server";
import { CATEGORY_OPTIONS } from "@/lib/categories";
import { apiError, firstUnknownField, isIntegerInRange, readJsonObject } from "@/lib/api-validation";
import { enqueueTopicSuggest, listTopicSuggestJobs } from "@/lib/topic-suggest-jobs";
import { harvestModeBlock } from "@/lib/harvest";

export async function GET(req: Request) {
  const params = new URL(req.url).searchParams;
  for (const key of params.keys()) {
    if (key !== "ids") return apiError(400, "unknown_query", `Unsupported query parameter: ${key}.`, key);
  }
  const rawIds = params.get("ids");
  if (rawIds !== null && !/^\d+(,\d+)*$/.test(rawIds)) {
    return apiError(400, "invalid_job_ids", "ids must be comma-separated positive integers.", "ids");
  }
  const ids = rawIds ? rawIds.split(",").map(Number) : [];
  if (ids.some((id) => !isIntegerInRange(id, 1, Number.MAX_SAFE_INTEGER)) || ids.length > 20) {
    return apiError(400, "invalid_job_ids", "ids must contain at most 20 positive integers.", "ids");
  }
  return NextResponse.json({ jobs: listTopicSuggestJobs(ids) });
}

export async function POST(req: Request) {
  const blocked = harvestModeBlock("주제 추천");
  if (blocked) return blocked;

  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, ["category", "count"]);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);
  if (
    body.category !== undefined &&
    (typeof body.category !== "string" || !(CATEGORY_OPTIONS as readonly string[]).includes(body.category))
  ) {
    return apiError(400, "invalid_category", "category must be one of the supported categories.", "category");
  }
  if (body.count !== undefined && !isIntegerInRange(body.count, 1, 10)) {
    return apiError(400, "invalid_count", "count must be an integer between 1 and 10.", "count");
  }
  const category = typeof body.category === "string" ? body.category : null;
  const queued = enqueueTopicSuggest({
    category,
    count: typeof body.count === "number" ? body.count : category ? 5 : 3,
  });
  return NextResponse.json(
    { jobId: queued.job.id, inserted: queued.inserted },
    { status: 202 }
  );
}
