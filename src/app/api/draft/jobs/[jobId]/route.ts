import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { projectDraftJob } from "@/lib/draft-jobs";
import { getJob, requestJobCancellation } from "@/lib/jobs";
import { transitionTopicStatus } from "@/lib/topic-state";
import { apiError, positiveInteger } from "@/lib/api-validation";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) {
    return apiError(400, "invalid_job_id", "jobId must be a positive integer.", "jobId");
  }
  const job = draftJob(jobId);
  if (!job) return NextResponse.json({ error: "job not found" }, { status: 404 });
  return NextResponse.json(projectDraftJob(job));
}

export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const jobId = positiveInteger((await params).jobId);
  if (jobId === null) {
    return apiError(400, "invalid_job_id", "jobId must be a positive integer.", "jobId");
  }
  const job = draftJob(jobId);
  if (!job) return NextResponse.json({ error: "job not found" }, { status: 404 });
  const result = requestJobCancellation(jobId, "사용자가 초안 생성을 취소했습니다.");
  if (result === "terminal") {
    return NextResponse.json({ error: "job already finished" }, { status: 409 });
  }
  if (result === "cancelled") recoverPendingTopic(projectDraftJob(job).payload.topicId);
  return NextResponse.json({ jobId, cancellation: result }, { status: 202 });
}

function draftJob(id: number) {
  if (!Number.isInteger(id) || id <= 0) return null;
  const job = getJob(id);
  return job?.queue_version === 1 && job.type === "draft" ? job : null;
}

function recoverPendingTopic(topicId: number) {
  const conn = db();
  const topic = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as
    | { status: string }
    | undefined;
  if (!topic || (topic.status !== "drafting" && topic.status !== "thumbnailing")) return;
  const hasDraft = conn.prepare("SELECT 1 FROM drafts WHERE topic_id = ? LIMIT 1").get(topicId);
  transitionTopicStatus(conn, topicId, hasDraft ? "review" : "queued");
}
