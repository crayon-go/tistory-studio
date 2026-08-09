import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { splitTags } from "@/lib/content-analysis";

export async function GET() {
  const rows = db()
    .prepare(
      `SELECT t.category, d.tags
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.tags IS NOT NULL`
    )
    .all() as { category: string; tags: string | null }[];

  const tagCounts = new Map<string, number>();
  const categoryCounts = new Map<string, number>();
  for (const row of rows) {
    categoryCounts.set(row.category, (categoryCounts.get(row.category) ?? 0) + 1);
    for (const tag of splitTags(row.tags ?? "")) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  return NextResponse.json({
    tags: [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
    categories: [...categoryCounts.entries()]
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
  });
}
