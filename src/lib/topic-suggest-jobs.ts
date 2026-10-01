import { randomUUID } from "node:crypto";
import { db } from "./db";
import {
  enqueueJob,
  getJob,
  requestJobCancellation,
  retryJob,
  type CancellationResult,
  type JobProgress,
  type JobRecord,
} from "./jobs";

export const TOPIC_SUGGEST_JOB_TYPE = "topics.suggest";
export const TOPIC_SUGGEST_RESOURCE = "topics.suggest";

export interface TopicSuggestPayload {
  category: string | null;
  count: number;
}

export interface TopicSuggestResult {
  added: number;
  ids: number[];
  /** 추천과 함께 자동 등록된 초안 작업 수. 수확 실험 중에는 0. */
  drafts_enqueued?: number;
  skipped_duplicates: number;
  /** 목표 대비 부족분. 0이 아니어도 추가된 주제는 그대로 살린다. */
  shortfall?: number;
  shortfall_categories?: { category: string; target: number; selected: number; candidates: number }[];
  shortfall_reasons?: string;
  sources: {
    trends_count: number;
    opportunities_count: number;
    competition_count: number;
    competition_errors: { keyword: string; message: string }[];
    search_ad_count: number;
    search_ad_errors: string[];
    search_ad_skipped: boolean;
    trend_errors: { source: string; message: string }[];
    gsc: "loaded" | "skipped";
  };
}

export interface TopicSuggestJobView {
  id: number;
  status: JobRecord["status"];
  payload: TopicSuggestPayload;
  progress: JobProgress | null;
  result: TopicSuggestResult | null;
  error: string | null;
  cancelRequested: boolean;
  attempts: number;
  maxAttempts: number;
  retryOfId: number | null;
}

export class TopicSuggestJobError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
  }
}

export function enqueueTopicSuggest(payload: TopicSuggestPayload): {
  job: JobRecord;
  inserted: boolean;
} {
  const conn = db();
  return conn.transaction(() => {
    const active = conn.prepare(
      `SELECT * FROM jobs WHERE queue_version = 1 AND type = ?
       AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 1`
    ).get(TOPIC_SUGGEST_JOB_TYPE) as JobRecord | undefined;
    if (active) return { job: active, inserted: false };
    return enqueueJob(TOPIC_SUGGEST_JOB_TYPE, payload, {
      idempotencyKey: `${TOPIC_SUGGEST_JOB_TYPE}:${randomUUID()}`,
      maxAttempts: 2,
      resourceKey: TOPIC_SUGGEST_RESOURCE,
    });
  }).immediate();
}

export function listTopicSuggestJobs(ids: number[] = []): TopicSuggestJobView[] {
  const selected = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0).slice(0, 20);
  const idClause = selected.length > 0 ? ` OR id IN (${selected.map(() => "?").join(",")})` : "";
  const rows = db().prepare(
    `SELECT * FROM jobs WHERE queue_version = 1 AND type = ?
       AND (status IN ('pending', 'running')${idClause})
     ORDER BY id DESC`
  ).all(TOPIC_SUGGEST_JOB_TYPE, ...selected) as JobRecord[];
  return rows.map(projectTopicSuggestJob);
}

export function getTopicSuggestJob(id: number): TopicSuggestJobView | null {
  const job = getJob(id);
  if (!job || job.queue_version !== 1 || job.type !== TOPIC_SUGGEST_JOB_TYPE) return null;
  return projectTopicSuggestJob(job);
}

export function cancelTopicSuggestJob(id: number): CancellationResult {
  if (!getTopicSuggestJob(id)) return "not_found";
  return requestJobCancellation(id, "사용자가 주제 추천을 취소했습니다.");
}

export function retryTopicSuggestJob(id: number): JobRecord {
  if (!getTopicSuggestJob(id)) throw new TopicSuggestJobError("주제 추천 작업을 찾을 수 없습니다.", 404);
  try {
    return retryJob(id);
  } catch (error) {
    throw new TopicSuggestJobError(error instanceof Error ? error.message : String(error), 409);
  }
}

export function projectTopicSuggestJob(job: JobRecord): TopicSuggestJobView {
  if (job.queue_version !== 1 || job.type !== TOPIC_SUGGEST_JOB_TYPE) {
    throw new Error(`Job ${job.id} is not a durable topic suggestion job`);
  }
  return {
    id: job.id,
    status: job.status,
    payload: parseJson<TopicSuggestPayload>(job.payload)!,
    progress: parseJson<JobProgress>(job.progress),
    result: parseJson<TopicSuggestResult>(job.result),
    error: job.error,
    cancelRequested: job.cancel_requested_at_ms !== null,
    attempts: job.attempts,
    maxAttempts: job.max_attempts,
    retryOfId: job.retry_of_id,
  };
}

function parseJson<T>(value: string | null): T | null {
  if (!value) return null;
  return JSON.parse(value) as T;
}
