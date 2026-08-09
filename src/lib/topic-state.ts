import { db, type TopicStatus } from "./db";

const ALLOWED_TRANSITIONS: Record<TopicStatus, TopicStatus[]> = {
  queued: ["drafting", "archived"],
  drafting: ["thumbnailing", "review", "queued", "archived"],
  thumbnailing: ["review", "queued", "archived"],
  review: ["ready", "drafting", "archived"],
  ready: ["scheduled", "review", "archived"],
  scheduled: ["published", "ready", "archived"],
  published: ["archived"],
  archived: ["queued"],
};

export function canTransitionTopicStatus(from: string, to: TopicStatus): boolean {
  return (ALLOWED_TRANSITIONS[from as TopicStatus] ?? []).includes(to);
}

export function transitionTopicStatus(
  conn: ReturnType<typeof db>,
  topicId: number,
  to: TopicStatus
) {
  const row = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as
    | { status: string }
    | undefined;
  if (!row) throw new Error("topic not found");
  if (row.status === to) return;
  if (!canTransitionTopicStatus(row.status, to)) {
    throw new Error(`invalid topic status transition: ${row.status} -> ${to}`);
  }
  conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(to, topicId);
}
