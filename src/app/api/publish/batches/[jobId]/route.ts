import { NextResponse } from "next/server";
import { getPublishBatch } from "@/lib/publish-batch";
import { apiError, positiveInteger } from "@/lib/api-validation";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) {
    return apiError(400, "invalid_job_id", "jobId must be a positive integer.", "jobId");
  }
  const batch = getPublishBatch(jobId);
  if (!batch) return NextResponse.json({ error: "batch not found" }, { status: 404 });
  return NextResponse.json({ batch });
}
