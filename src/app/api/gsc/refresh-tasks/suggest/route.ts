import { NextResponse } from "next/server";
import { enqueueRewriteSuggest, RewriteJobError } from "@/lib/rewrite-jobs";

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; facts?: unknown };
  const id = Number(body.id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "유효한 작업 id가 필요합니다." }, { status: 400 });
  }
  if (body.facts !== undefined && typeof body.facts !== "string") {
    return NextResponse.json({ error: "facts는 문자열이어야 합니다." }, { status: 400 });
  }
  try {
    const queued = enqueueRewriteSuggest(id, typeof body.facts === "string" ? body.facts.trim() || null : null);
    return NextResponse.json(
      { queued: queued.inserted, jobId: queued.job.id, status: queued.job.status, taskId: id },
      { status: queued.inserted ? 202 : 200 }
    );
  } catch (error) {
    const status = error instanceof RewriteJobError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
