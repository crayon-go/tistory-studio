import { NextResponse } from "next/server";
import { positiveInteger } from "@/lib/api-validation";
import {
  cancelTopicSuggestJob,
  getTopicSuggestJob,
  retryTopicSuggestJob,
  TopicSuggestJobError,
} from "@/lib/topic-suggest-jobs";

type Context = { params: Promise<{ jobId: string }> };

export async function GET(_req: Request, { params }: Context) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  const job = getTopicSuggestJob(id);
  if (!job) return NextResponse.json({ error: "topic suggestion job not found" }, { status: 404 });
  return NextResponse.json({ job });
}

export async function DELETE(_req: Request, { params }: Context) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  const cancellation = cancelTopicSuggestJob(id);
  if (cancellation === "not_found") {
    return NextResponse.json({ error: "topic suggestion job not found" }, { status: 404 });
  }
  if (cancellation === "terminal") {
    return NextResponse.json({ error: "topic suggestion job already finished" }, { status: 409 });
  }
  return NextResponse.json(
    { cancellation, job: getTopicSuggestJob(id) },
    { status: cancellation === "requested" ? 202 : 200 }
  );
}

export async function POST(_req: Request, { params }: Context) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  try {
    const job = retryTopicSuggestJob(id);
    return NextResponse.json({ jobId: job.id, status: job.status, retryOfId: id }, { status: 202 });
  } catch (error) {
    const status = error instanceof TopicSuggestJobError ? error.status : 409;
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
