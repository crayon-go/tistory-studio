import { NextResponse } from "next/server";
import { positiveInteger } from "@/lib/api-validation";
import { getRewriteJobView } from "@/lib/rewrite-jobs";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ jobId: string }> }
) {
  const id = positiveInteger((await params).jobId);
  if (id === null) return NextResponse.json({ error: "invalid_job_id" }, { status: 400 });
  const job = getRewriteJobView(id);
  if (!job) return NextResponse.json({ error: "rewrite job not found" }, { status: 404 });
  return NextResponse.json({ job });
}
