import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { clampNumber } from "@/lib/utils";

const TYPES = new Set(["session", "selector", "image", "schedule", "network", "editor", "unknown"]);

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const type = searchParams.get("type") ?? "";
  const limit = clampNumber(Number(searchParams.get("limit") ?? 50), 1, 200);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (type && TYPES.has(type)) {
    where.push("COALESCE(pf.failure_type, 'unknown') = ?");
    params.push(type);
  }

  const rows = db()
    .prepare(
      `SELECT pf.id, pf.draft_id, pf.topic_id, pf.scheduled_at,
              COALESCE(pf.failure_type, 'unknown') as failure_type,
              pf.diagnostics_dir, pf.error, pf.failed_at, d.title
       FROM publish_failures pf
       LEFT JOIN drafts d ON d.id = pf.draft_id
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY pf.failed_at DESC
       LIMIT ?`
    )
    .all(...params, limit);

  const types = db()
    .prepare(
      `SELECT COALESCE(failure_type, 'unknown') as type, COUNT(*) as count
       FROM publish_failures
       GROUP BY COALESCE(failure_type, 'unknown')
       ORDER BY count DESC, type`
    )
    .all();

  return NextResponse.json({ failures: rows, types });
}
