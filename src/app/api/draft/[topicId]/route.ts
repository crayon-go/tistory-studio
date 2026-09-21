import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { enqueueJob } from "@/lib/jobs";
import type { DraftJobPayload } from "@/lib/draft-worker";
import { canTransitionTopicStatus, transitionTopicStatus } from "@/lib/topic-state";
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
    const result = conn.transaction(() => {
      const topic = conn
        .prepare("SELECT id, title, status FROM topics WHERE id = ?")
        .get(topicId) as { id: number; title: string; status: string } | undefined;
      if (!topic) return { kind: "not_found" as const };

      if (topic.status === "drafting" || topic.status === "thumbnailing") {
        const active = conn
          .prepare(
            `SELECT id FROM jobs
             WHERE queue_version = 1 AND type = 'draft' AND idempotency_key = ?
               AND status IN ('pending', 'running')
             ORDER BY id DESC LIMIT 1`
          )
          .get(`draft:${topic.id}`) as { id: number } | undefined;
        if (active) return { kind: "queued" as const, jobId: active.id, inserted: false };
      }

      if (!canTransitionTopicStatus(topic.status, "drafting")) {
        return { kind: "conflict" as const, status: topic.status };
      }

      const existingDraft = conn
        .prepare("SELECT id, revision FROM drafts WHERE topic_id = ?")
        .get(topic.id) as { id: number; revision: number } | undefined;
      const payload: DraftJobPayload = {
        topicId: topic.id,
        expectedDraft: existingDraft ?? null,
      };
      const queued = enqueueJob("draft", payload, {
        idempotencyKey: `draft:${topic.id}`,
        maxAttempts: 1,
      });
      transitionTopicStatus(conn, topic.id, "drafting");
      return {
        kind: "queued" as const,
        jobId: queued.job.id,
        inserted: queued.inserted,
      };
    }).immediate();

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
