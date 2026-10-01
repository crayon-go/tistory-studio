import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { promoteDraftToReady } from "@/lib/draft-ready";

// 편집기 "발행대기로" → 자동 승격과 같은 검사로 발행대기(ready) 상태로 전환.
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ draftId: string }> }
) {
  const { draftId } = await params;
  const result = await promoteDraftToReady(db(), Number(draftId));
  if (!result.ok) {
    return NextResponse.json(
      result.blocks ? { error: result.error, blocks: result.blocks } : { error: result.error },
      { status: result.status }
    );
  }
  return NextResponse.json({ ok: true, status: "ready" });
}
