import { NextResponse } from "next/server";
import {
  getFx,
  getHarvestBaseline,
  getKillMultiple,
  harvestVerdict,
  listHarvestDays,
  todaySeoul,
  upsertHarvestDay,
} from "@/lib/harvest";
import { apiError, firstUnknownField, readJsonObject } from "@/lib/api-validation";

const DAILY_FIELDS = ["date", "adsenseUsd", "affiliateKrw", "clicks", "note"] as const;

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export async function PUT(req: Request) {
  const parsed = await readJsonObject(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const unknown = firstUnknownField(body, DAILY_FIELDS);
  if (unknown) return apiError(400, "unknown_field", `Unsupported field: ${unknown}.`, unknown);

  if (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
    return apiError(400, "invalid_field", "date must be YYYY-MM-DD.", "date");
  }
  if (body.adsenseUsd !== undefined && !isNonNegativeNumber(body.adsenseUsd)) {
    return apiError(400, "invalid_field", "adsenseUsd must be a number >= 0.", "adsenseUsd");
  }
  if (body.affiliateKrw !== undefined && !isNonNegativeNumber(body.affiliateKrw)) {
    return apiError(400, "invalid_field", "affiliateKrw must be a number >= 0.", "affiliateKrw");
  }
  if (
    body.clicks !== undefined &&
    body.clicks !== null &&
    (!Number.isInteger(body.clicks) || (body.clicks as number) < 0)
  ) {
    return apiError(400, "invalid_field", "clicks must be a non-negative integer or null.", "clicks");
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
    return apiError(400, "invalid_field", "note must be a string or null.", "note");
  }

  const day = upsertHarvestDay({
    date: body.date,
    adsenseUsd: body.adsenseUsd as number | undefined,
    affiliateKrw: body.affiliateKrw as number | undefined,
    clicks: body.clicks as number | null | undefined,
    note: body.note as string | null | undefined,
  });

  const fx = getFx();
  const days = listHarvestDays(60);
  return NextResponse.json({
    day,
    days,
    verdict: harvestVerdict({
      baseline: getHarvestBaseline(),
      days,
      fx,
      killMultiple: getKillMultiple(),
      today: todaySeoul(),
    }),
  });
}
