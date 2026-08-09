import type Database from "better-sqlite3";
import { daysAgo, queryGscForPage } from "./gsc";

export interface RewriteMeasurementOptions {
  signal?: AbortSignal;
  onProgress?: (current: number, total: number, message: string) => void;
  queryPageStats?: typeof queryRewritePageStats;
}

export async function runDueRewriteMeasurements(
  conn: Database.Database,
  limit = 20,
  options: RewriteMeasurementOptions = {}
) {
  const rows = conn.prepare(
    `SELECT id, page FROM rewrite_apply_attempts
     WHERE state = 'applied' AND measure_due_at IS NOT NULL AND measured_at IS NULL
       AND datetime(measure_due_at) <= datetime('now')
     ORDER BY measure_due_at, id LIMIT ?`
  ).all(limit) as { id: number; page: string }[];
  let measured = 0;
  let failed = 0;
  const query = options.queryPageStats ?? queryRewritePageStats;
  for (const [index, row] of rows.entries()) {
    throwIfAborted(options.signal);
    try {
      const stats = await query(row.page);
      throwIfAborted(options.signal);
      conn.transaction(() => {
        conn.prepare(
          `UPDATE rewrite_apply_attempts SET measured_clicks = ?, measured_impressions = ?,
             measured_ctr = ?, measured_position = ?, measured_at = datetime('now'),
             measure_attempts = measure_attempts + 1, last_measure_error = NULL,
             updated_at = datetime('now') WHERE id = ? AND measured_at IS NULL`
        ).run(stats.clicks, stats.impressions, stats.ctr, stats.position, row.id);
        conn.prepare(
          `UPDATE content_refresh_history SET measured_ctr = ?, measured_impressions = ?,
             measured_position = ?, measured_at = datetime('now'), updated_at = datetime('now')
           WHERE latest_apply_attempt_id = ?`
        ).run(stats.ctr, stats.impressions, stats.position, row.id);
      })();
      measured++;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      failed++;
      conn.prepare(
        `UPDATE rewrite_apply_attempts SET measure_attempts = measure_attempts + 1,
           last_measure_error = ?, updated_at = datetime('now') WHERE id = ?`
      ).run(errorMessage(error), row.id);
    }
    options.onProgress?.(index + 1, rows.length, `리라이트 효과 측정 ${index + 1}/${rows.length}`);
  }
  const remaining = conn.prepare(
    `SELECT COUNT(*) AS count FROM rewrite_apply_attempts
     WHERE state = 'applied' AND measure_due_at IS NOT NULL AND measured_at IS NULL
       AND datetime(measure_due_at) <= datetime('now')`
  ).get() as { count: number };
  return { checked: rows.length, measured, failed, remaining: remaining.count };
}

export async function queryRewritePageStats(page: string) {
  const rows = await queryGscForPage(page, {
    startDate: daysAgo(28), endDate: daysAgo(2), rowLimit: 100,
  });
  let clicks = 0;
  let impressions = 0;
  let weightedPosition = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    weightedPosition += row.position * row.impressions;
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: impressions > 0 ? weightedPosition / impressions : 0,
  };
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Job cancelled");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
