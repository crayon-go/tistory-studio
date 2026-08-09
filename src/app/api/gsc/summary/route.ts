import { NextResponse } from "next/server";
import {
  queryGsc,
  getCached,
  setCached,
  daysAgo,
  isAuthorized,
  type GscRow,
} from "@/lib/gsc";
import { resolveTitles } from "@/lib/url-titles";

export const maxDuration = 60;

interface PageRow {
  url: string;
  title: string | null;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

interface QueryRow {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

// 캐시에 박는 GSC 응답 (title 없음 — 매번 응답 직전에 resolve)
interface RawGscData {
  range: { start: string; end: string; days: number };
  totals: { clicks: number; impressions: number; ctr: number; position: number };
  pages: Omit<PageRow, "title">[];
  queries: QueryRow[];
  fetchedAt: string;
}

interface SummaryResponse extends Omit<RawGscData, "pages"> {
  pages: PageRow[];
  cached: boolean;
}

export async function GET(req: Request) {
  if (!isAuthorized()) {
    return NextResponse.json({ error: "not_authorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const days = Math.min(Math.max(Number(url.searchParams.get("days") ?? 28), 1), 90);
  const force = url.searchParams.get("force") === "1";

  // Search Console 데이터는 보통 2~3일 지연
  const startDate = daysAgo(days + 2);
  const endDate = daysAgo(2);
  // 캐시 버전 prefix v2 — 옛 캐시(title 통째로 박힌 형식)와 분리하기 위함
  const cacheKey = `summary-v2:${days}:${startDate}:${endDate}`;

  // GSC 데이터 자체는 하루에 한 번 정도만 갱신되지만,
  // 사용자 체감 신선도 위해 1시간으로 단축. 캐시 hit 시 비용 0.
  let raw: RawGscData | null = null;
  let cacheHit = false;
  if (!force) {
    raw = getCached<RawGscData>(cacheKey, 1);
    cacheHit = Boolean(raw);
  }

  if (!raw) {
    try {
      const [pageRows, queryRows] = await Promise.all([
        queryGsc({ startDate, endDate, dimensions: ["page"], rowLimit: 100 }),
        queryGsc({ startDate, endDate, dimensions: ["query"], rowLimit: 50 }),
      ]);

      raw = {
        range: { start: startDate, end: endDate, days },
        totals: aggregate(pageRows),
        pages: pageRows.map((r) => ({
          url: r.keys[0] ?? "",
          clicks: r.clicks,
          impressions: r.impressions,
          ctr: r.ctr,
          position: r.position,
        })),
        queries: queryRows.map((r) => ({
          query: r.keys[0] ?? "",
          clicks: r.clicks,
          impressions: r.impressions,
          ctr: r.ctr,
          position: r.position,
        })),
        fetchedAt: new Date().toISOString(),
      };

      setCached(cacheKey, raw);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return NextResponse.json({ error: message }, { status: 500 });
    }
  }

  // 캐시에 박지 않는 부분 — 매 응답마다 url_titles 캐시 + 신규 fetch로 해결
  const TITLE_RESOLVE_LIMIT = 30;
  const allUrls = raw.pages.slice(0, TITLE_RESOLVE_LIMIT).map((p) => p.url).filter(Boolean);
  const titleMap = await resolveTitles(allUrls);

  const response: SummaryResponse = {
    range: raw.range,
    totals: raw.totals,
    pages: raw.pages.map((p) => ({ ...p, title: titleMap[p.url] ?? null })),
    queries: raw.queries,
    fetchedAt: raw.fetchedAt,
    cached: cacheHit,
  };

  return NextResponse.json(response);
}

function aggregate(rows: GscRow[]) {
  if (rows.length === 0) return { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  let clicks = 0;
  let impressions = 0;
  let positionWeighted = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
    positionWeighted += r.position * r.impressions;
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : 0,
    position: impressions > 0 ? positionWeighted / impressions : 0,
  };
}
