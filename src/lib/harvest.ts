// 수확 실험(2주) — "발행을 멈추고 이미 순위가 있는 글의 세션당 가치를 올려본다"의 계측·판정.
//
// 왜 총수익이 아니라 세션당 가치로 판정하는가:
// 실험 중에는 새 글을 만들지 않으므로 트래픽이 계절/알고리즘에 따라 흔들린다.
// 총수익은 그 흔들림에 묻히지만, 세션당 가치(그날 수익 ÷ 그날 클릭)는
// 수익모델 교체(광고 소급 삽입·제휴)의 효과만 분리해 보여준다.
//
// 애드센스는 조회 API를 붙이지 않았다 — 하루 한 번 콘솔 숫자를 사람이 적는 편이
// OAuth 스코프를 하나 더 늘리는 것보다 싸고, 2주 실험에는 충분하다.

import { apiError } from "./api-validation";
import { db, getHarvestMode, getSetting, setSetting } from "./db";

export const HARVEST_BASELINE_KEY = "harvest_baseline";
export const HARVEST_FX_KEY = "harvest_fx_krw_per_usd";
export const HARVEST_KILL_MULTIPLE_KEY = "harvest_kill_multiple";

export const DEFAULT_FX_KRW_PER_USD = 1400;
/** 세션당 가치가 baseline의 몇 배가 되어야 계속할 가치가 있는가 (실험 합격선). */
export const DEFAULT_KILL_MULTIPLE = 10;
/** 판정 창 — 실험 시작 후 이 일수가 지나면 합격/불합격을 확정한다. */
export const EXPERIMENT_WINDOW_DAYS = 14;
/** 이동평균 창 — 애드센스 일수익은 하루 단위 분산이 커서 7일로 평활한다. */
export const ROLLING_WINDOW_DAYS = 7;
/** 이 일수 미만이면 아직 판정하지 않는다. */
export const MIN_DAYS_FOR_VERDICT = 3;

export interface HarvestDay {
  date: string; // YYYY-MM-DD
  adsenseUsd: number;
  affiliateKrw: number;
  clicks: number | null; // GSC 클릭 (없으면 세션당 가치 계산 불가)
  note: string | null;
  updatedAt?: string;
}

export interface HarvestBaseline {
  startedAt: string; // YYYY-MM-DD — 실험 시작일
  clicksPerDay: number;
  adsenseUsdPerDay: number;
  fx: number;
  sessionValueKrw: number;
}

// ===== 순수 계산 =====

/** 그날의 총수익(원). 애드센스는 스냅샷 환율로 환산해 제휴 수익과 같은 단위로 만든다. */
export function dayRevenueKrw(day: Pick<HarvestDay, "adsenseUsd" | "affiliateKrw">, fx: number): number {
  return day.adsenseUsd * fx + day.affiliateKrw;
}

/** 세션당 가치(원/클릭). 클릭이 없거나 0이면 계산 불가 → null. */
export function sessionValueKrw(day: HarvestDay, fx: number): number | null {
  if (day.clicks === null || day.clicks <= 0) return null;
  return dayRevenueKrw(day, fx) / day.clicks;
}

/**
 * 최근 n일 세션당 가치의 평균. 일별 평균이 아니라 '합계 수익 ÷ 합계 클릭'으로 낸다
 * (클릭이 적은 날의 튀는 값이 평균을 흔들지 않도록 클릭 가중).
 */
export function rollingSessionValueKrw(
  days: HarvestDay[],
  fx: number,
  window = ROLLING_WINDOW_DAYS
): { value: number | null; days: number; clicks: number; revenueKrw: number } {
  const usable = days
    .filter((d) => d.clicks !== null && d.clicks > 0)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, window);
  const clicks = usable.reduce((sum, d) => sum + (d.clicks ?? 0), 0);
  const revenueKrw = usable.reduce((sum, d) => sum + dayRevenueKrw(d, fx), 0);
  return {
    value: clicks > 0 ? revenueKrw / clicks : null,
    days: usable.length,
    clicks,
    revenueKrw,
  };
}

export type HarvestStatus =
  | "not_started" // baseline 스냅샷 전
  | "collecting" // 데이터가 판정에 못 미침
  | "running" // 판정 창(14일) 안, 아직 합격선 미달
  | "pass" // 합격선 도달 → 니치 전환으로 확장
  | "fail"; // 판정 창을 넘겼는데 합격선 미달 → 종료 권고

export interface HarvestVerdict {
  status: HarvestStatus;
  elapsedDays: number | null;
  remainingDays: number | null;
  currentSessionValueKrw: number | null;
  baselineSessionValueKrw: number | null;
  targetSessionValueKrw: number | null;
  multipleOfBaseline: number | null;
  dataDays: number;
  message: string;
}

/** 실험의 날짜 기준은 KST — 애드센스 콘솔과 티스토리 통계가 모두 KST로 집계된다. */
export function todaySeoul(): string {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
}

export function daysBetween(fromIsoDate: string, toIsoDate: string): number {
  const from = Date.parse(`${fromIsoDate}T00:00:00Z`);
  const to = Date.parse(`${toIsoDate}T00:00:00Z`);
  if (Number.isNaN(from) || Number.isNaN(to)) return 0;
  return Math.round((to - from) / 86_400_000);
}

/**
 * 판정에 쓸 날짜만 남긴다 — 실험 시작 이전은 버린다.
 *
 * GSC가 과거 클릭을 자동으로 채우는 반면 그 시절 수익칸은 아무도 입력하지 않아 0으로
 * 남아 있다. 섞으면 세션당 가치가 0에 눌린 채 이동창(7일)이 굴러가는 동안 판정이
 * 계속 거짓말을 한다. 대시보드·CLI·판정이 같은 필터를 써야 숫자가 어긋나지 않는다.
 */
export function experimentDays(days: HarvestDay[], baseline: HarvestBaseline | null): HarvestDay[] {
  if (!baseline) return days;
  return days.filter((d) => d.date >= baseline.startedAt);
}

export function harvestVerdict(input: {
  baseline: HarvestBaseline | null;
  days: HarvestDay[];
  fx: number;
  killMultiple: number;
  today: string; // YYYY-MM-DD
  windowDays?: number;
}): HarvestVerdict {
  const { baseline, days, fx, killMultiple, today } = input;
  const windowDays = input.windowDays ?? EXPERIMENT_WINDOW_DAYS;
  const rolling = rollingSessionValueKrw(experimentDays(days, baseline), fx);

  if (!baseline) {
    return {
      status: "not_started",
      elapsedDays: null,
      remainingDays: null,
      currentSessionValueKrw: rolling.value,
      baselineSessionValueKrw: null,
      targetSessionValueKrw: null,
      multipleOfBaseline: null,
      dataDays: rolling.days,
      message: "실험을 시작하면 baseline(시작 시점의 세션당 가치)을 고정하고 판정이 시작됩니다.",
    };
  }

  const elapsedDays = daysBetween(baseline.startedAt, today);
  const remainingDays = Math.max(0, windowDays - elapsedDays);
  const target = baseline.sessionValueKrw * killMultiple;
  const multiple =
    rolling.value !== null && baseline.sessionValueKrw > 0
      ? rolling.value / baseline.sessionValueKrw
      : null;

  const base = {
    elapsedDays,
    remainingDays,
    currentSessionValueKrw: rolling.value,
    baselineSessionValueKrw: baseline.sessionValueKrw,
    targetSessionValueKrw: target,
    multipleOfBaseline: multiple,
    dataDays: rolling.days,
  };

  if (rolling.value !== null && rolling.value >= target) {
    return {
      ...base,
      status: "pass",
      message: `합격선 도달 — 세션당 가치가 baseline의 ${multiple?.toFixed(1)}배입니다. 니치 전환으로 확장할 근거가 생겼습니다.`,
    };
  }
  if (rolling.days < MIN_DAYS_FOR_VERDICT) {
    return {
      ...base,
      status: "collecting",
      message: `데이터 ${rolling.days}일 — 판정에는 최소 ${MIN_DAYS_FOR_VERDICT}일이 필요합니다.`,
    };
  }
  if (elapsedDays < windowDays) {
    return {
      ...base,
      status: "running",
      message: `${elapsedDays}/${windowDays}일 경과 — 현재 baseline의 ${multiple?.toFixed(1) ?? "?"}배 (합격선 ${killMultiple}배).`,
    };
  }
  return {
    ...base,
    status: "fail",
    message: `${windowDays}일이 지났고 세션당 가치가 baseline의 ${multiple?.toFixed(1) ?? "?"}배에 머물렀습니다(합격선 ${killMultiple}배). 사전에 정한 기준대로 종료를 권고합니다.`,
  };
}

// ===== 저장소 =====

interface HarvestRow {
  date: string;
  adsense_usd: number;
  affiliate_krw: number;
  clicks: number | null;
  note: string | null;
  updated_at: string | null;
}

function toDay(row: HarvestRow): HarvestDay {
  return {
    date: row.date,
    adsenseUsd: row.adsense_usd,
    affiliateKrw: row.affiliate_krw,
    clicks: row.clicks,
    note: row.note,
    updatedAt: row.updated_at ?? undefined,
  };
}

export function listHarvestDays(limit = 60): HarvestDay[] {
  const rows = db()
    .prepare(
      `SELECT date, adsense_usd, affiliate_krw, clicks, note, updated_at
         FROM harvest_revenue ORDER BY date DESC LIMIT ?`
    )
    .all(limit) as HarvestRow[];
  return rows.map(toDay);
}

export interface HarvestDayInput {
  date: string;
  adsenseUsd?: number;
  affiliateKrw?: number;
  clicks?: number | null;
  note?: string | null;
}

/** 하루치 기록 upsert. 넘기지 않은 필드는 기존 값을 유지한다(클릭만 GSC로 따로 채우기 위함). */
export function upsertHarvestDay(input: HarvestDayInput): HarvestDay {
  const existing = db()
    .prepare(
      `SELECT date, adsense_usd, affiliate_krw, clicks, note, updated_at
         FROM harvest_revenue WHERE date = ?`
    )
    .get(input.date) as HarvestRow | undefined;

  const next = {
    date: input.date,
    adsense_usd: input.adsenseUsd ?? existing?.adsense_usd ?? 0,
    affiliate_krw: input.affiliateKrw ?? existing?.affiliate_krw ?? 0,
    clicks: input.clicks !== undefined ? input.clicks : existing?.clicks ?? null,
    note: input.note !== undefined ? input.note : existing?.note ?? null,
  };
  db()
    .prepare(
      `INSERT INTO harvest_revenue (date, adsense_usd, affiliate_krw, clicks, note, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(date) DO UPDATE SET
         adsense_usd = excluded.adsense_usd,
         affiliate_krw = excluded.affiliate_krw,
         clicks = excluded.clicks,
         note = excluded.note,
         updated_at = datetime('now')`
    )
    .run(next.date, next.adsense_usd, next.affiliate_krw, next.clicks, next.note);
  return toDay({ ...next, updated_at: null });
}

// ===== 비용 잠금 =====

/**
 * 수확 모드에서 '돈 쓰는 작업'을 막는다. 실험의 전제가 "새 글을 만들지 않는다"이고,
 * 초안 1건이 곧 API 비용(≈$1)이라 의지가 아니라 스위치로 잠근다.
 * 리라이트·제휴 삽입은 값이 거의 없어 잠그지 않는다 — 실험의 수단 그 자체이기도 하다.
 */
export function harvestModeBlock(action: string): Response | null {
  if (!getHarvestMode()) return null;
  return apiError(
    409,
    "harvest_mode",
    `수확 실험 중에는 ${action}이 잠깁니다. 계속하려면 /harvest에서 수확 모드를 끄세요.`
  );
}

// ===== 소급 수익화 대상 선정 =====

export interface MonetizedRecord {
  page: string;
  postId: string | null;
  adsInserted: number;
  ctaInserted: number;
  detail: string | null;
  appliedAt: string | null;
}

export function listMonetized(): MonetizedRecord[] {
  const rows = db()
    .prepare(
      `SELECT page, post_id, ads_inserted, cta_inserted, detail, applied_at
         FROM harvest_monetized ORDER BY applied_at DESC`
    )
    .all() as {
    page: string;
    post_id: string | null;
    ads_inserted: number;
    cta_inserted: number;
    detail: string | null;
    applied_at: string | null;
  }[];
  return rows.map((r) => ({
    page: r.page,
    postId: r.post_id,
    adsInserted: r.ads_inserted,
    ctaInserted: r.cta_inserted,
    detail: r.detail,
    appliedAt: r.applied_at,
  }));
}

export function recordMonetized(input: {
  page: string;
  postId?: string | null;
  adsInserted: number;
  ctaInserted: number;
  detail?: string | null;
}): void {
  db()
    .prepare(
      `INSERT INTO harvest_monetized (page, post_id, ads_inserted, cta_inserted, detail, applied_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(page) DO UPDATE SET
         post_id = excluded.post_id,
         ads_inserted = harvest_monetized.ads_inserted + excluded.ads_inserted,
         cta_inserted = harvest_monetized.cta_inserted + excluded.cta_inserted,
         detail = excluded.detail,
         applied_at = datetime('now')`
    )
    .run(
      input.page,
      input.postId ?? null,
      input.adsInserted,
      input.ctaInserted,
      input.detail ?? null
    );
}

/**
 * 인아티클 광고가 자동 삽입되기 시작한 시점.
 * 이 날짜 이전에 발행된 글은 본문에 내 광고가 하나도 없다 — 소급 삽입 1순위 근거.
 */
export function adsenseSlotConfiguredAt(): string | null {
  const row = db()
    .prepare("SELECT updated_at FROM settings WHERE key = 'adsense_in_article_slot'")
    .get() as { updated_at: string | null } | undefined;
  return row?.updated_at ?? null;
}

export interface HarvestTarget {
  page: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
  publishedAt: string | null;
  /** 발행 시점 기준으로 내 인아티클 광고가 들어갔을 것으로 보이는가(추정). */
  adsExpected: boolean;
  monetized: MonetizedRecord | null;
}

/**
 * 클릭 상위 페이지를 소급 수익화 우선순위로 정렬한다.
 * 정렬 기준은 '광고 없는 글의 클릭' — 클릭 1,000회짜리 글에 광고가 없는 것이
 * 클릭 10회짜리 글 100개를 손보는 것보다 압도적으로 크다.
 */
export function selectHarvestTargets(
  gscPages: { page: string; clicks: number; impressions: number; ctr: number; position: number }[],
  limit = 20
): HarvestTarget[] {
  const cutoff = adsenseSlotConfiguredAt();
  const published = new Map<string, string | null>();
  for (const row of db()
    .prepare(
      "SELECT tistory_url, MIN(published_at) AS published_at FROM posts WHERE tistory_url IS NOT NULL GROUP BY tistory_url"
    )
    .all() as { tistory_url: string; published_at: string | null }[]) {
    published.set(normalizePage(row.tistory_url), row.published_at);
  }
  const monetized = new Map(listMonetized().map((m) => [normalizePage(m.page), m]));

  return gscPages
    .map((row) => {
      const key = normalizePage(row.page);
      const publishedAt = published.get(key) ?? null;
      return {
        page: row.page,
        clicks: row.clicks,
        impressions: row.impressions,
        ctr: row.ctr,
        position: row.position,
        publishedAt,
        adsExpected: Boolean(cutoff && publishedAt && publishedAt >= cutoff),
        monetized: monetized.get(key) ?? null,
      };
    })
    .sort((a, b) => {
      // 아직 손대지 않은 글 우선 → 광고 없을 가능성이 높은 글 우선 → 클릭 순.
      const aDone = a.monetized ? 1 : 0;
      const bDone = b.monetized ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      if (a.adsExpected !== b.adsExpected) return a.adsExpected ? 1 : -1;
      return b.clicks - a.clicks;
    })
    .slice(0, limit);
}

/** GSC page URL과 posts.tistory_url 표기 차이(끝 슬래시·프로토콜) 흡수. */
export function normalizePage(url: string): string {
  return url.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase();
}

export function getFx(): number {
  const raw = Number(getSetting(HARVEST_FX_KEY));
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FX_KRW_PER_USD;
}

export function getKillMultiple(): number {
  const raw = Number(getSetting(HARVEST_KILL_MULTIPLE_KEY));
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_KILL_MULTIPLE;
}

export function getHarvestBaseline(): HarvestBaseline | null {
  const raw = getSetting(HARVEST_BASELINE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<HarvestBaseline>;
    if (
      typeof parsed.startedAt !== "string" ||
      typeof parsed.clicksPerDay !== "number" ||
      typeof parsed.adsenseUsdPerDay !== "number" ||
      typeof parsed.fx !== "number" ||
      typeof parsed.sessionValueKrw !== "number"
    ) {
      return null;
    }
    return parsed as HarvestBaseline;
  } catch {
    return null;
  }
}

/** 실험 시작 — 그 순간의 세션당 가치를 고정한다. 이후 이 값이 판정 기준이 된다. */
export function startHarvestExperiment(input: {
  startedAt: string;
  clicksPerDay: number;
  adsenseUsdPerDay: number;
  fx?: number;
}): HarvestBaseline {
  const fx = input.fx ?? getFx();
  const baseline: HarvestBaseline = {
    startedAt: input.startedAt,
    clicksPerDay: input.clicksPerDay,
    adsenseUsdPerDay: input.adsenseUsdPerDay,
    fx,
    sessionValueKrw:
      input.clicksPerDay > 0 ? (input.adsenseUsdPerDay * fx) / input.clicksPerDay : 0,
  };
  setSetting(HARVEST_BASELINE_KEY, JSON.stringify(baseline));
  return baseline;
}
