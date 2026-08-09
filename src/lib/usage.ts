import { db } from "./db";

export interface UsageInput {
  feature: string;
  model?: string | null;
  topicId?: number | null;
  draftId?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheCreateTokens?: number | null;
}

export function recordUsage(input: UsageInput) {
  db()
    .prepare(
      `INSERT INTO usage_events (
        feature, model, topic_id, draft_id,
        input_tokens, output_tokens, cache_read_tokens, cache_create_tokens
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.feature,
      input.model ?? null,
      input.topicId ?? null,
      input.draftId ?? null,
      input.inputTokens ?? 0,
      input.outputTokens ?? 0,
      input.cacheReadTokens ?? 0,
      input.cacheCreateTokens ?? 0
    );
}
