import { NextResponse } from "next/server";
import { apiError, positiveInteger } from "@/lib/api-validation";
import { DRAFT_REPAIR_JOB_TYPE } from "@/lib/draft-repair";
import { projectDraftRepairJob } from "@/lib/draft-repair-jobs";
import { getJob, requestJobCancellation } from "@/lib/jobs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) return apiError(400, "invalid_job_id", "job id must be positive", "jobId");
  const job = getJob(jobId);
  if (!job || job.queue_version !== 1 || job.type !== DRAFT_REPAIR_JOB_TYPE) {
    return NextResponse.json({ error: "job not found" }, { status: 404 });
  }
  return NextResponse.json(projectDraftRepairJob(job));
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) return apiError(400, "invalid_job_id", "job id must be positive", "jobId");
  const job = getJob(jobId);
  if (!job || job.queue_version !== 1 || job.type !== DRAFT_REPAIR_JOB_TYPE) {
    return NextResponse.json({ error: "job not found" }, { status: 404 });
  }
  const cancellation = requestJobCancellation(jobId, "사용자가 자동 콘텐츠 수리를 취소했습니다.");
  if (cancellation === "terminal") return NextResponse.json({ error: "job already finished" }, { status: 409 });
  return NextResponse.json({ jobId, cancellation }, { status: 202 });
}
