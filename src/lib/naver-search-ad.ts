import crypto from "node:crypto";
import { getCached, setCached } from "./gsc";

export interface NaverSearchAdKeyword {
  keyword: string;
  monthlyPcQcCnt: number;
  monthlyMobileQcCnt: number;
  monthlySearches: number;
  competition: string | null;
  bid: number | null;
}

const BASE_URL = "https://api.searchad.naver.com";
const CACHE_HOURS = 24 * 7;

export async function fetchNaverSearchAdKeywords(
  keywords: string[],
  opts?: { limit?: number; force?: boolean }
): Promise<{ items: NaverSearchAdKeyword[]; errors: string[]; skipped: boolean }> {
  const apiKey = process.env.NAVER_SEARCH_AD_API_KEY;
  const secret = process.env.NAVER_SEARCH_AD_SECRET_KEY;
  const customerId = process.env.NAVER_SEARCH_AD_CUSTOMER_ID;
  // keywordstool API는 공백 포함 키워드를 400으로 거부한다 — 공백을 제거해 조회
  // ("chatgpt 사용법" → "chatgpt사용법"; 네이버 검색량 집계도 붙여쓴 형태 기준).
  // 특수문자도 불허하므로 한글·영숫자만 남긴다. 5개 초과 시에도 400이 나므로 5개로 제한.
  const selected = [
    ...new Set(
      keywords
        .map((keyword) => keyword.trim().replace(/[^0-9a-zA-Z가-힣]/g, ""))
        .filter((keyword) => keyword.length >= 2)
    ),
  ].slice(0, Math.min(opts?.limit ?? 5, 5));
  if (!apiKey || !secret || !customerId || selected.length === 0) {
    return { items: [], errors: apiKey || secret || customerId ? [] : ["NAVER_SEARCH_AD_* 환경변수 없음"], skipped: true };
  }

  const cacheKey = `search-ad:${selected.join("|").toLowerCase()}`;
  if (!opts?.force) {
    const cached = getCached<NaverSearchAdKeyword[]>(cacheKey, CACHE_HOURS);
    if (cached) return { items: cached, errors: [], skipped: false };
  }

  const uri = "/keywordstool";
  const timestamp = String(Date.now());
  const query = new URLSearchParams({ hintKeywords: selected.join(","), showDetail: "1" });
  const res = await fetch(`${BASE_URL}${uri}?${query.toString()}`, {
    headers: {
      "X-Timestamp": timestamp,
      "X-API-KEY": apiKey,
      "X-Customer": customerId,
      "X-Signature": sign(timestamp, "GET", uri, secret),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { items: [], errors: [`HTTP ${res.status}: ${(await res.text()).slice(0, 180)}`], skipped: false };
  }
  const data = (await res.json()) as { keywordList?: Record<string, unknown>[] };
  const items = (data.keywordList ?? []).map(parseKeyword).filter((item): item is NaverSearchAdKeyword => Boolean(item));
  setCached(cacheKey, items);
  return { items, errors: [], skipped: false };
}

function parseKeyword(row: Record<string, unknown>): NaverSearchAdKeyword | null {
  const keyword = String(row.relKeyword ?? row.keyword ?? "").trim();
  if (!keyword) return null;
  const pc = parseCount(row.monthlyPcQcCnt);
  const mobile = parseCount(row.monthlyMobileQcCnt);
  return {
    keyword,
    monthlyPcQcCnt: pc,
    monthlyMobileQcCnt: mobile,
    monthlySearches: pc + mobile,
    competition: typeof row.compIdx === "string" ? row.compIdx : null,
    bid: typeof row.bidAmt === "number" ? row.bidAmt : typeof row.bidAmt === "string" ? Number(row.bidAmt) || null : null,
  };
}

function parseCount(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return 0;
  if (value.startsWith("<")) return Number(value.replace(/\D/g, "")) || 0;
  return Number(value.replace(/,/g, "")) || 0;
}

function sign(timestamp: string, method: string, uri: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${method}.${uri}`).digest("base64");
}
