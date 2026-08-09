import { NextResponse } from "next/server";
import { daysAgo, isAuthorized, queryGsc } from "@/lib/gsc";
import { db } from "@/lib/db";
import { classifyPost, sortByActionPriority, summarize, type AuditInput } from "@/lib/content-audit";

export const maxDuration = 60;

interface PostMetaRow {
  tistory_url: string;
  title: string | null;
  category: string | null;
  published_at: string | null;
}

// 발행글 저성과 재점검: GSC 90일 페이지 성과 + DB 메타(제목·발행일)를 합쳐 분류한다.
export async function GET() {
  if (!isAuthorized()) {
    return NextResponse.json({ error: "GSC OAuth 미연결" }, { status: 400 });
  }

  // 1) GSC 90일 페이지 성과 (색인된 모든 글 — 시스템 밖 글 포함)
  const rows = await queryGsc({
    startDate: daysAgo(92),
    endDate: daysAgo(2),
    dimensions: ["page"],
    rowLimit: 1000,
  });
  const gscByUrl = new Map(rows.map((r) => [r.keys[0] ?? "", r]));

  // 2) DB 메타 (제목·발행일) — URL 기준 매핑
  const metaRows = db()
    .prepare(
      `SELECT p.tistory_url, d.title, t.category, p.published_at
       FROM posts p JOIN drafts d ON d.id = p.draft_id JOIN topics t ON t.id = d.topic_id
       WHERE p.cancelled_at IS NULL
         AND p.tistory_url IS NOT NULL AND p.tistory_url != ''`
    )
    .all() as PostMetaRow[];
  const metaByUrl = new Map(metaRows.map((m) => [m.tistory_url, m]));

  // 3) GSC에 나타난 모든 URL을 평가 대상으로. (노출 0이라 GSC에 아예 없는 글은
  //    DB 메타로 보강 — 발행됐는데 노출 0인 글도 prune 후보로 잡아야 하므로.)
  const allUrls = new Set<string>([...gscByUrl.keys(), ...metaByUrl.keys()].filter(Boolean));
  const nowMs = Date.now();

  const inputs: AuditInput[] = [];
  for (const url of allUrls) {
    if (!/^https?:\/\//.test(url)) continue;
    const g = gscByUrl.get(url);
    const m = metaByUrl.get(url);
    let ageDays: number | null = null;
    if (m?.published_at) {
      const t = new Date(m.published_at.replace(" ", "T") + "Z").getTime();
      if (!Number.isNaN(t)) ageDays = Math.floor((nowMs - t) / 86_400_000);
    }
    inputs.push({
      url,
      title: m?.title ?? null,
      impressions: g?.impressions ?? 0,
      clicks: g?.clicks ?? 0,
      ctr: g?.ctr ?? 0,
      position: g?.position ?? 0,
      ageDays,
    });
  }

  const classified = inputs.map(classifyPost);
  const sorted = sortByActionPriority(classified);
  const summary = summarize(classified);

  return NextResponse.json({
    summary,
    // 액션 필요한 것만(too_new·healthy 제외) 추려 반환하되, 전체 요약은 위 summary로 제공.
    rows: sorted.filter((r) => r.verdict !== "healthy" && r.verdict !== "too_new"),
  });
}
