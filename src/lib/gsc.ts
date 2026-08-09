import { google } from "googleapis";
import { OAuth2Client } from "google-auth-library";
import { db } from "./db";

const SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly"];

interface GscTokenRow {
  access_token: string | null;
  refresh_token: string | null;
  expiry_date: number | null;
  scope: string | null;
}

export function oauthClient(): OAuth2Client {
  const clientId = process.env.GSC_CLIENT_ID;
  const clientSecret = process.env.GSC_CLIENT_SECRET;
  const redirectUri = process.env.GSC_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("GSC_CLIENT_ID / GSC_CLIENT_SECRET / GSC_REDIRECT_URI가 환경변수에 없음");
  }
  const client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

  const row = db()
    .prepare("SELECT access_token, refresh_token, expiry_date, scope FROM gsc_tokens WHERE id = 1")
    .get() as GscTokenRow | undefined;

  if (row?.refresh_token) {
    client.setCredentials({
      access_token: row.access_token ?? undefined,
      refresh_token: row.refresh_token,
      expiry_date: row.expiry_date ?? undefined,
      scope: row.scope ?? undefined,
    });
  }

  client.on("tokens", (tokens) => {
    saveTokens(tokens);
  });

  return client;
}

export function authorizeUrl(state: string): string {
  const client = oauthClient();
  return client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES,
    state,
  });
}

export function saveTokens(tokens: {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  scope?: string | null;
}) {
  const conn = db();
  const existing = conn
    .prepare("SELECT refresh_token FROM gsc_tokens WHERE id = 1")
    .get() as { refresh_token: string | null } | undefined;

  // refresh_token은 첫 동의 때만 옴 — 새 응답이 없으면 기존 값 유지
  const refreshToken = tokens.refresh_token ?? existing?.refresh_token ?? null;

  conn
    .prepare(
      `INSERT INTO gsc_tokens (id, access_token, refresh_token, expiry_date, scope, updated_at)
       VALUES (1, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         expiry_date = excluded.expiry_date,
         scope = excluded.scope,
         updated_at = datetime('now')`
    )
    .run(
      tokens.access_token ?? null,
      refreshToken,
      tokens.expiry_date ?? null,
      tokens.scope ?? null
    );
}

export function isAuthorized(): boolean {
  const row = db()
    .prepare("SELECT refresh_token FROM gsc_tokens WHERE id = 1")
    .get() as { refresh_token: string | null } | undefined;
  return Boolean(row?.refresh_token);
}

export interface GscRow {
  keys: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface GscQueryParams {
  startDate: string; // YYYY-MM-DD
  endDate: string;
  dimensions: ("date" | "query" | "page" | "country" | "device")[];
  rowLimit?: number;
}

export async function queryGsc(params: GscQueryParams): Promise<GscRow[]> {
  const auth = oauthClient();
  const siteUrl = process.env.GSC_SITE_URL;
  if (!siteUrl) throw new Error("GSC_SITE_URL이 없음");

  const sc = google.searchconsole({ version: "v1", auth });
  const res = await sc.searchanalytics.query({
    siteUrl,
    requestBody: {
      startDate: params.startDate,
      endDate: params.endDate,
      dimensions: params.dimensions,
      rowLimit: params.rowLimit ?? 1000,
    },
  });

  const rows = res.data.rows ?? [];
  return rows.map((r) => ({
    keys: r.keys ?? [],
    clicks: r.clicks ?? 0,
    impressions: r.impressions ?? 0,
    ctr: r.ctr ?? 0,
    position: r.position ?? 0,
  }));
}

// 특정 페이지로 유입된 검색어 목록 (노출 내림차순). 개선안 생성용.
export async function queryGscForPage(
  page: string,
  opts?: { startDate?: string; endDate?: string; rowLimit?: number }
): Promise<GscRow[]> {
  const auth = oauthClient();
  const siteUrl = process.env.GSC_SITE_URL;
  if (!siteUrl) throw new Error("GSC_SITE_URL이 없음");

  const sc = google.searchconsole({ version: "v1", auth });
  const res = await sc.searchanalytics.query({
    siteUrl,
    requestBody: {
      startDate: opts?.startDate ?? daysAgo(92),
      endDate: opts?.endDate ?? daysAgo(2),
      dimensions: ["query"],
      dimensionFilterGroups: [
        { filters: [{ dimension: "page", operator: "equals", expression: page }] },
      ],
      rowLimit: opts?.rowLimit ?? 25,
    },
  });
  const rows = res.data.rows ?? [];
  return rows
    .map((r) => ({
      keys: r.keys ?? [],
      clicks: r.clicks ?? 0,
      impressions: r.impressions ?? 0,
      ctr: r.ctr ?? 0,
      position: r.position ?? 0,
    }))
    .sort((a, b) => b.impressions - a.impressions);
}

export function getCached<T>(key: string, maxAgeHours: number): T | null {
  const row = db()
    .prepare(
      "SELECT payload, fetched_at FROM gsc_daily_cache WHERE cache_key = ? AND fetched_at > datetime('now', ?)"
    )
    .get(key, `-${maxAgeHours} hours`) as { payload: string } | undefined;
  if (!row) return null;
  return JSON.parse(row.payload) as T;
}

export function setCached(key: string, value: unknown) {
  db()
    .prepare(
      `INSERT INTO gsc_daily_cache (cache_key, payload, fetched_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = datetime('now')`
    )
    .run(key, JSON.stringify(value));
}

export function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
