import "../envConfig";

import os from "node:os";
import { startBackupScheduler } from "../src/lib/backups";
import { closeDb } from "../src/lib/db";
import { draftJobHandler } from "../src/lib/draft-worker";
import { draftRepairJobHandler } from "../src/lib/draft-repair";
import { draftEditorialJobHandler } from "../src/lib/draft-editorial";
import { runWorker, type JobHandlerRegistry } from "../src/lib/job-worker";
import { createLogger } from "../src/lib/logger";
import {
  publishVerificationJobHandler,
  startMaintenanceScheduler,
  strategyMeasurementJobHandler,
} from "../src/lib/maintenance-jobs";
import { publishJobHandler } from "../src/lib/publish-worker";
import { topicSuggestJobHandler } from "../src/lib/topic-suggest-worker";
import {
  rewriteApplyJobHandler,
  rewriteMeasureJobHandler,
  rewriteSuggestJobHandler,
} from "../src/lib/rewrite-worker";
import { startWorkerRuntime } from "../src/lib/runtime-worker-lock";

const handlers: JobHandlerRegistry = {
  draft: draftJobHandler,
  "draft.repair": draftRepairJobHandler,
  "editorial.review": draftEditorialJobHandler,
  "topics.suggest": topicSuggestJobHandler,
  "publish.run": publishJobHandler,
  "publish.verify": publishVerificationJobHandler,
  "strategy.measure": strategyMeasurementJobHandler,
  "rewrite.suggest": rewriteSuggestJobHandler,
  "rewrite.apply": rewriteApplyJobHandler,
  "rewrite.measure": rewriteMeasureJobHandler,
};

const controller = new AbortController();
const owner = `${os.hostname()}:${process.pid}`;
const log = createLogger({ service: "worker", owner });
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => controller.abort(signal));
}

async function main() {
  const stopRuntime = startWorkerRuntime(owner);
  const cleanup: (() => void | Promise<void>)[] = [stopRuntime, closeDb];
  try {
    log.info("worker.started");
    const stopScheduler = startMaintenanceScheduler(controller.signal, {
      onError(error) {
        log.error("scheduler.failed", error, { scheduler: "maintenance" });
      },
    });
    cleanup.push(() => {
      stopScheduler();
      log.info("scheduler.stopped", { scheduler: "maintenance" });
    });
    log.info("scheduler.started", { scheduler: "maintenance" });
    const stopBackupScheduler = startBackupScheduler(controller.signal, {
      onError(error) {
        log.error("scheduler.failed", error, { scheduler: "backup" });
      },
    });
    cleanup.push(async () => {
      await stopBackupScheduler();
      log.info("scheduler.stopped", { scheduler: "backup" });
    });
    log.info("scheduler.started", { scheduler: "backup" });
    await runWorker({
      owner,
      handlers,
      signal: controller.signal,
      heartbeatMs: 1_000,
      onError(error, job) {
        log.error("job.failed", error, {
          jobId: job.id,
          jobType: job.type,
          attempt: job.attempts,
          maxAttempts: job.max_attempts,
        });
      },
    });
  } finally {
    const reason = controller.signal.aborted ? String(controller.signal.reason) : "completed";
    controller.abort("worker stopped");
    // Attempt every cleanup, keeping admission until schedulers and DB are closed.
    const errors: unknown[] = [];
    for (const stop of cleanup.reverse()) {
      try {
        await stop();
      } catch (error) {
        errors.push(error);
      }
    }
    log.info("worker.stopped", { reason });
    if (errors.length) throw new AggregateError(errors, "Worker cleanup failed");
  }
}

void main().catch((error) => {
  log.error("worker.fatal", error);
  process.exitCode = 1;
});
