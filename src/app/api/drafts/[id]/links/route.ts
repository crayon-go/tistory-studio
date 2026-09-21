import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { rankLinkCandidates, stripRelatedPostsSection } from "@/lib/content-analysis";
import { publishedLinkSources } from "@/lib/internal-links";

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const conn = db();
  const draft = conn
    .prepare(
      `SELECT d.id, d.title, d.body_md, t.category, t.keyword
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(Number(id)) as
    | { id: number; title: string; body_md: string; category: string; keyword: string | null }
    | undefined;

  if (!draft) return NextResponse.json({ error: "not found" }, { status: 404 });

  const rows = publishedLinkSources(draft.id);
  const text = `${draft.title} ${draft.keyword ?? ""} ${stripRelatedPostsSection(draft.body_md ?? "")}`;
  const candidates = rankLinkCandidates(text, draft.category, rows, 5);

  return NextResponse.json({ candidates });
}
