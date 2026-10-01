import { db } from "./db";
import { enqueueJob } from "./jobs";
import type { DraftJobPayload } from "./draft-worker";
import { canTransitionTopicStatus, transitionTopicStatus } from "./topic-state";

export type DraftEnqueueResult =
  | { kind: "queued"; jobId: number; inserted: boolean }
  | { kind: "not_found" }
  | { kind: "conflict"; status: string };

// 주제 하나의 초안 작업을 등록하고 drafting으로 전환한다. 호출자가 트랜잭션을 잡는다.
// 수동 생성(/api/draft/[topicId])과 추천 직후 자동 생성이 같은 규칙을 쓴다.
export function enqueueDraftForTopic(conn: ReturnType<typeof db>, topicId: number): DraftEnqueueResult {
  const topic = conn
    .prepare("SELECT id, status FROM topics WHERE id = ?")
    .get(topicId) as { id: number; status: string } | undefined;
  if (!topic) return { kind: "not_found" };

  if (topic.status === "drafting" || topic.status === "thumbnailing") {
    const active = conn
      .prepare(
        `SELECT id FROM jobs
         WHERE queue_version = 1 AND type = 'draft' AND idempotency_key = ?
           AND status IN ('pending', 'running')
         ORDER BY id DESC LIMIT 1`
      )
      .get(`draft:${topic.id}`) as { id: number } | undefined;
    if (active) return { kind: "queued", jobId: active.id, inserted: false };
  }

  if (!canTransitionTopicStatus(topic.status, "drafting")) {
    return { kind: "conflict", status: topic.status };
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
  return { kind: "queued", jobId: queued.job.id, inserted: queued.inserted };
}
