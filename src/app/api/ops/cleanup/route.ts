import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { cleanupThumbnailState } from "@/lib/thumbnail-cache";

export async function POST() {
  const conn = db();
  const tx = conn.transaction(() => {
    const jobs = conn
      .prepare(
        `DELETE FROM jobs
         WHERE status IN ('succeeded', 'cancelled')
           AND datetime(updated_at) < datetime('now', '-30 days')`
      )
      .run();
    const usage = conn
      .prepare(
        `DELETE FROM usage_events
         WHERE datetime(created_at) < datetime('now', '-180 days')`
      )
      .run();
    return {
      deletedJobs: jobs.changes,
      deletedUsageEvents: usage.changes,
    };
  });

  const database = tx();
  const thumbnails = await cleanupThumbnailState(conn);
  return NextResponse.json({ ok: true, ...database, thumbnails });
}
