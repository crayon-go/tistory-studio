import { EDITORIAL_REVIEW_JOB_TYPE, type DraftEditorialOutcome, type DraftEditorialPayload } from "./draft-editorial";
import type { JobRecord } from "./jobs";

export function projectDraftEditorialJob(job: JobRecord) {
  if (job.type !== EDITORIAL_REVIEW_JOB_TYPE || job.queue_version !== 1) throw new Error(`Job ${job.id} is not an editorial review job`);
  return {
    id: job.id,
    status: job.status,
    cancelRequested: job.cancel_requested_at_ms !== null,
    payload: JSON.parse(job.payload ?? "null") as DraftEditorialPayload,
    progress: job.progress ? JSON.parse(job.progress) : null,
    result: job.result ? JSON.parse(job.result) as DraftEditorialOutcome : null,
    error: job.error,
  };
}
