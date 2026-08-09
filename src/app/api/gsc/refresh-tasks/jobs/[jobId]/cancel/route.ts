import { NextResponse } from "next/server";
import { positiveInteger } from "@/lib/api-validation";
import { cancelRewriteJob, getRewriteJobView } from "@/lib/rewrite-jobs";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  const cancellation = cancelRewriteJob(id);
  if (cancellation === "not_found") return NextResponse.json({ error: "rewrite job not found" }, { status: 404 });
  if (cancellation === "terminal") return NextResponse.json({ error: "작업이 종료되었거나 외부 제출 이후입니다." }, { status: 409 });
  return NextResponse.json({ cancellation, job: getRewriteJobView(id) }, { status: cancellation === "requested" ? 202 : 200 });
}
