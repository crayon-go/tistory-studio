import { NextResponse } from "next/server";
import { isAuthorized } from "@/lib/gsc";
import { enqueueStrategyMeasurement } from "@/lib/maintenance-jobs";

export const maxDuration = 120;

export async function POST() {
  if (!isAuthorized()) {
    return NextResponse.json({ error: "GSC OAuth 미연결" }, { status: 400 });
  }
  const result = enqueueStrategyMeasurement();
  return NextResponse.json(
    { queued: result.inserted, jobId: result.job.id, status: result.job.status },
    { status: result.inserted ? 202 : 200 }
  );
}
