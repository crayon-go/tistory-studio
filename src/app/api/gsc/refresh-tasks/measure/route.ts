import { NextResponse } from "next/server";
import { isAuthorized } from "@/lib/gsc";
import { enqueueRewriteMeasurement } from "@/lib/rewrite-jobs";

export async function POST() {
  if (!isAuthorized()) return NextResponse.json({ error: "GSC OAuth 미연결" }, { status: 400 });
  const queued = enqueueRewriteMeasurement();
  return NextResponse.json(
    { queued: queued.inserted, jobId: queued.job.id, status: queued.job.status },
    { status: queued.inserted ? 202 : 200 }
  );
}
