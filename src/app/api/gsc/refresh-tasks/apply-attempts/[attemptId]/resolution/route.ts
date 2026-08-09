import { NextResponse } from "next/server";
import { positiveInteger } from "@/lib/api-validation";
import { resolveRewriteApplyAttempt, RewriteJobError } from "@/lib/rewrite-jobs";

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ attemptId: string }> }
) {
  const id = positiveInteger((await params).attemptId);
  if (id === null) return NextResponse.json({ error: "invalid_attempt_id" }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as { outcome?: unknown; note?: unknown };
  if (body.outcome !== "confirmed_applied" && body.outcome !== "confirmed_absent") {
    return NextResponse.json({ error: "invalid_outcome" }, { status: 400 });
  }
  if (typeof body.note !== "string") return NextResponse.json({ error: "invalid_note" }, { status: 400 });
  try {
    const result = resolveRewriteApplyAttempt(id, { outcome: body.outcome, note: body.note });
    return NextResponse.json(result);
  } catch (error) {
    const status = error instanceof RewriteJobError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
  }
}
