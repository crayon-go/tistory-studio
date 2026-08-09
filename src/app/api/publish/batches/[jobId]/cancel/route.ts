import { NextResponse } from "next/server";
import { cancelPublishBatch, getPublishBatch } from "@/lib/publish-batch";
import { apiError, positiveInteger } from "@/lib/api-validation";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) {
    return apiError(400, "invalid_job_id", "jobId must be a positive integer.", "jobId");
  }
  const result = cancelPublishBatch(jobId);
  if (result === "not_found") {
    return NextResponse.json({ error: "batch not found" }, { status: 404 });
  }
  if (result === "terminal") {
    return NextResponse.json({ error: "batch already finished" }, { status: 409 });
  }
  return NextResponse.json({ cancellation: result, batch: getPublishBatch(jobId) }, { status: 202 });
}
