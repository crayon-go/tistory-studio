import { NextResponse } from "next/server";
import { enqueuePublishVerification } from "@/lib/maintenance-jobs";

export const maxDuration = 60;

export async function POST() {
  const result = enqueuePublishVerification();
  return NextResponse.json(
    { ok: true, queued: result.inserted, jobId: result.job.id, status: result.job.status },
    { status: result.inserted ? 202 : 200 }
  );
}
