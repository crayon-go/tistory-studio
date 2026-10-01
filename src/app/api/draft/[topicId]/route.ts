import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { enqueueDraftForTopic } from "@/lib/draft-enqueue";
import { harvestModeBlock } from "@/lib/harvest";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ topicId: string }> }
) {
  const blocked = harvestModeBlock("초안 생성");
  if (blocked) return blocked;

  const { topicId: rawTopicId } = await params;
  const topicId = Number(rawTopicId);
  if (!Number.isInteger(topicId) || topicId <= 0) {
    return NextResponse.json({ error: "invalid topic id" }, { status: 400 });
  }

  const conn = db();
  try {
    const result = conn.transaction(() => enqueueDraftForTopic(conn, topicId)).immediate();

    if (result.kind === "not_found") {
      return NextResponse.json({ error: "topic not found" }, { status: 404 });
    }
    if (result.kind === "conflict") {
      return NextResponse.json(
        { error: `현재 상태(${result.status})에서는 초안을 생성할 수 없습니다.` },
        { status: 409 }
      );
    }
    return NextResponse.json(
      { jobId: result.jobId, inserted: result.inserted },
      { status: 202 }
    );
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}
