import { NextResponse } from "next/server";
import { positiveInteger } from "@/lib/api-validation";
import { retryRewriteJob, RewriteJobError } from "@/lib/rewrite-jobs";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  try {
    const job = retryRewriteJob(id);
    return NextResponse.json({ jobId: job.id, status: job.status, retryOfId: id }, { status: 202 });
  } catch (error) {
    const status = error instanceof RewriteJobError ? error.status : 409;
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
