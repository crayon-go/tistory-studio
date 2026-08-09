import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { projectDraftJob } from "@/lib/draft-jobs";
import type { JobRecord } from "@/lib/jobs";

export async function GET(req: Request) {
  const ids = new URL(req.url).searchParams
    .get("ids")
    ?.split(",")
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0)
    .slice(0, 100) ?? [];
  const idClause = ids.length > 0 ? ` OR id IN (${ids.map(() => "?").join(",")})` : "";
  const rows = db()
    .prepare(
      `SELECT * FROM jobs
       WHERE queue_version = 1 AND type = 'draft'
         AND (status IN ('pending', 'running')${idClause})
       ORDER BY id`
    )
    .all(...ids) as JobRecord[];
  return NextResponse.json({ jobs: rows.map(projectDraftJob) });
}
