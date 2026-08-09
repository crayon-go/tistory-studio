import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const rows = db()
    .prepare(
      `SELECT id, title, saved_at, source
       FROM draft_versions
       WHERE draft_id = ?
       ORDER BY saved_at DESC
       LIMIT 8`
    )
    .all(Number(id));
  return NextResponse.json({ versions: rows });
}
