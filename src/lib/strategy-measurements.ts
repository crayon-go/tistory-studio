import { db } from "./db";
import { queryGsc, daysAgo } from "./gsc";
import { updateExperimentMeasurement } from "./experiment-log";

export const STRATEGY_MEASURE_DAYS = [7, 21, 60] as const;

export interface StrategyMeasurementRunResult {
  checked: number;
  measured: number;
  remaining: number;
}

export interface StrategyMeasurementRunOptions {
  signal?: AbortSignal;
  onProgress?: (current: number, total: number, message: string) => void;
}

export function ensureStrategyMeasurementsForPost(
  conn: ReturnType<typeof db>,
  input: { postId: number; draftId: number; topicId: number; tistoryUrl: string | null; publishedAt?: string | null }
) {
  const publishedAt = parseDate(input.publishedAt) ?? new Date();
  const stmt = conn.prepare(
    `INSERT OR IGNORE INTO strategy_measurements
      (post_id, draft_id, topic_id, tistory_url, measure_day, due_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const day of STRATEGY_MEASURE_DAYS) {
    const due = new Date(publishedAt.getTime() + day * 86_400_000);
    stmt.run(input.postId, input.draftId, input.topicId, input.tistoryUrl, day, due.toISOString());
  }
}

export async function runDueStrategyMeasurements(
  conn: ReturnType<typeof db>,
  limit = 20,
  options: StrategyMeasurementRunOptions = {}
): Promise<StrategyMeasurementRunResult> {
  const due = conn
    .prepare(
      `SELECT id, tistory_url, measure_day, topic_id
       FROM strategy_measurements
       WHERE status = 'pending' AND datetime(due_at) <= datetime('now')
       ORDER BY due_at ASC
       LIMIT ?`
    )
    .all(limit) as { id: number; tistory_url: string | null; measure_day: number; topic_id: number }[];

  let measured = 0;
  for (const [index, row] of due.entries()) {
    throwIfAborted(options.signal);
    if (!row.tistory_url) {
      conn.prepare("UPDATE strategy_measurements SET status = 'skipped', measured_at = datetime('now') WHERE id = ?").run(row.id);
      options.onProgress?.(index + 1, due.length, `전략 측정 ${index + 1}/${due.length}`);
      continue;
    }
    const endDate = daysAgo(2);
    const startDate = daysAgo(row.measure_day + 2);
    const metrics = await queryGsc({
      startDate,
      endDate,
      dimensions: ["page"],
      rowLimit: 1000,
    });
    throwIfAborted(options.signal);
    const metric = metrics.find((item) => normalizeUrl(item.keys[0] ?? "") === normalizeUrl(row.tistory_url ?? ""));
    conn
      .prepare(
        `UPDATE strategy_measurements
         SET measured_at = datetime('now'), clicks = ?, impressions = ?, ctr = ?, position = ?, status = 'measured'
         WHERE id = ?`
      )
      .run(metric?.clicks ?? 0, metric?.impressions ?? 0, metric?.ctr ?? 0, metric?.position ?? 0, row.id);
    updateExperimentMeasurement(conn, {
      topicId: row.topic_id,
      measureDay: row.measure_day,
      clicks: metric?.clicks ?? 0,
      impressions: metric?.impressions ?? 0,
      ctr: metric?.ctr ?? 0,
      position: metric?.position ?? 0,
    });
    measured++;
    options.onProgress?.(index + 1, due.length, `전략 측정 ${index + 1}/${due.length}`);
  }

  const remaining = conn
    .prepare("SELECT COUNT(*) as count FROM strategy_measurements WHERE status = 'pending' AND datetime(due_at) <= datetime('now')")
    .get() as { count: number };
  return { checked: due.length, measured, remaining: remaining.count };
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Job cancelled");
}

function parseDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeUrl(url: string): string {
  return url.replace(/\/$/, "");
}
