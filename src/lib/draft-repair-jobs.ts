import type { JobRecord } from "./jobs";
import { DRAFT_REPAIR_JOB_TYPE, type DraftRepairOutcome, type DraftRepairPayload } from "./draft-repair";

export function projectDraftRepairJob(job: JobRecord) {
  if (job.type !== DRAFT_REPAIR_JOB_TYPE || job.queue_version !== 1) {
    throw new Error(`Job ${job.id} is not a durable draft repair job`);
  }
  return {
    id: job.id,
    status: job.status,
    cancelRequested: job.cancel_requested_at_ms !== null,
    payload: parse<DraftRepairPayload>(job.payload),
    progress: job.progress ? parse<unknown>(job.progress) : null,
    result: job.result ? parse<DraftRepairOutcome>(job.result) : null,
    error: job.error,
  };
}

function parse<T>(value: string | null): T {
  return JSON.parse(value ?? "null") as T;
}
