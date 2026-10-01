import type { JobRecord } from "./jobs";
import type { DraftJobPayload, DraftProgressDetail } from "./draft-worker";

export const DRAFT_CONCURRENCY = 3;

export interface DraftJobResult {
  draftId: number;
  ready?: boolean;
  /** 발행대기로 자동 전환하지 못한 사유. 글은 review에 남는다. */
  readyBlocked?: string;
}

export interface DraftJobView {
  id: number;
  status: JobRecord["status"];
  cancelRequested: boolean;
  payload: DraftJobPayload;
  progress: DraftProgressDetail | null;
  result: DraftJobResult | null;
  error: string | null;
}

export function projectDraftJob(job: JobRecord): DraftJobView {
  if (job.type !== "draft" || job.queue_version !== 1) {
    throw new Error(`Job ${job.id} is not a durable draft job`);
  }
  return {
    id: job.id,
    status: job.status,
    cancelRequested: job.cancel_requested_at_ms !== null,
    payload: parseJson(job.payload) as DraftJobPayload,
    progress: job.progress
      ? ((parseJson(job.progress) as { detail?: DraftProgressDetail }).detail ?? null)
      : null,
    result: job.result ? (parseJson(job.result) as DraftJobResult) : null,
    error: job.error,
  };
}

function parseJson(value: string | null): unknown {
  if (!value) return null;
  return JSON.parse(value) as unknown;
}
