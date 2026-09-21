"use client";

// 수확 실험(2주) 대시보드.
// 하나의 질문에만 답하는 화면이다 — "세션당 가치가 합격선에 닿았는가, 아니면 접어야 하는가."
// 그래서 총수익·발행량 같은 숫자는 일부러 넣지 않았다. 판정을 흐리기만 한다.

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Lock, LockOpen } from "lucide-react";
import { fetchJson } from "@/lib/client-api";
import type { HarvestBaseline, HarvestDay, HarvestTarget, HarvestVerdict } from "@/lib/harvest";

interface HarvestResponse {
  today: string;
  fx: number;
  killMultiple: number;
  harvestMode: boolean;
  adsenseConfigured: boolean;
  baseline: HarvestBaseline | null;
  verdict: HarvestVerdict;
  rolling: { value: number | null; days: number; clicks: number; revenueKrw: number };
  rollingWindowDays: number;
  experimentWindowDays: number;
  days: HarvestDay[];
  targets: HarvestTarget[];
  warnings: string[];
}

const STATUS_STYLE: Record<HarvestVerdict["status"], { label: string; className: string }> = {
  not_started: { label: "시작 전", className: "bg-zinc-100 text-zinc-700" },
  collecting: { label: "데이터 수집 중", className: "bg-sky-100 text-sky-800" },
  running: { label: "실험 진행 중", className: "bg-amber-100 text-amber-800" },
  pass: { label: "합격", className: "bg-emerald-100 text-emerald-800" },
  fail: { label: "종료 권고", className: "bg-rose-100 text-rose-800" },
};

function won(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined) return "—";
  return `${value.toFixed(digits)}원`;
}

export default function HarvestPage() {
  const [data, setData] = useState<HarvestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [startUsd, setStartUsd] = useState("0.15");

  const load = useCallback(
    () =>
      fetchJson<HarvestResponse>("/api/harvest")
        .then((next) => {
          setData(next);
          setError(null);
        })
        .catch((e: unknown) => {
          setError(e instanceof Error ? e.message : "불러오기 실패");
        }),
    []
  );

  useEffect(() => {
    let cancelled = false;
    fetchJson<HarvestResponse>("/api/harvest")
      .then((next) => {
        if (!cancelled) setData(next);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "불러오기 실패");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  function mutate(input: RequestInfo, init: RequestInit) {
    setBusy(true);
    return fetchJson(input, init)
      .then(load)
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : "요청 실패");
      })
      .finally(() => setBusy(false));
  }

  const verdict = data?.verdict;
  const status = verdict ? STATUS_STYLE[verdict.status] : null;

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-6 py-4">
          <Link
            href="/"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
          >
            <ArrowLeft className="h-4 w-4" /> Studio
          </Link>
          <span className="text-xs text-zinc-400">|</span>
          <h1 className="text-sm font-semibold">수확 실험 (2주)</h1>
          {data && (
            <span
              className={`ml-auto inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${
                data.harvestMode ? "bg-emerald-100 text-emerald-800" : "bg-zinc-100 text-zinc-600"
              }`}
            >
              {data.harvestMode ? <Lock className="h-3 w-3" /> : <LockOpen className="h-3 w-3" />}
              수확 모드 {data.harvestMode ? "ON — 발행·초안 잠김" : "OFF"}
            </span>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-6 py-6">
        {error && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
            {error}
          </div>
        )}
        {data?.warnings.map((w) => (
          <div
            key={w}
            className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
          >
            {w}
          </div>
        ))}

        {/* 판정 */}
        <section className="rounded-lg border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex items-center gap-3">
            <h2 className="text-base font-semibold">판정</h2>
            {status && (
              <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${status.className}`}>
                {status.label}
              </span>
            )}
          </div>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">{verdict?.message ?? "…"}</p>

          <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Metric
              label={`현재 세션당 가치 (${data?.rollingWindowDays ?? 7}일)`}
              value={won(verdict?.currentSessionValueKrw)}
            />
            <Metric label="baseline" value={won(verdict?.baselineSessionValueKrw)} />
            <Metric
              label={`합격선 (×${data?.killMultiple ?? 10})`}
              value={won(verdict?.targetSessionValueKrw)}
            />
            <Metric
              label="경과"
              value={
                verdict?.elapsedDays === null || verdict?.elapsedDays === undefined
                  ? "—"
                  : `${verdict.elapsedDays}/${data?.experimentWindowDays ?? 14}일`
              }
            />
          </div>

          {data && !data.baseline && (
            <div className="mt-5 flex flex-wrap items-end gap-3 border-t pt-4 dark:border-zinc-800">
              <label className="text-xs text-zinc-500">
                최근 애드센스 일평균 수익 (USD)
                <input
                  value={startUsd}
                  onChange={(e) => setStartUsd(e.target.value)}
                  className="mt-1 block w-32 rounded border px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-800"
                />
              </label>
              <button
                disabled={busy || !Number.isFinite(Number(startUsd))}
                onClick={() =>
                  mutate("/api/harvest/start", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ adsenseUsdPerDay: Number(startUsd) }),
                  })
                }
                className="rounded-md bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
              >
                실험 시작 (baseline 고정 + 수확 모드 ON)
              </button>
              <p className="text-xs text-zinc-500">
                baseline 클릭은 GSC 최근 28일 실측으로 채웁니다.
              </p>
            </div>
          )}

          {data?.baseline && (
            <div className="mt-5 flex items-center gap-3 border-t pt-4 dark:border-zinc-800">
              <button
                disabled={busy}
                onClick={() =>
                  mutate("/api/harvest", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ harvestMode: !data.harvestMode }),
                  })
                }
                className="rounded-md border px-3 py-1.5 text-sm dark:border-zinc-700"
              >
                수확 모드 {data.harvestMode ? "끄기" : "켜기"}
              </button>
              <p className="text-xs text-zinc-500">
                시작 {data.baseline.startedAt} · baseline 클릭 {data.baseline.clicksPerDay.toFixed(1)}
                /일 · ${data.baseline.adsenseUsdPerDay.toFixed(3)}/일 · 환율 {data.baseline.fx}
              </p>
            </div>
          )}
        </section>

        {/* 일별 기록 */}
        <section className="rounded-lg border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">일별 기록</h2>
          <p className="mt-1 text-xs text-zinc-500">
            클릭은 GSC에서 자동으로 채웁니다(확정까지 2일 지연). 애드센스 수익만 콘솔에서 보고
            적어주세요 — 이 한 칸이 실험의 유일한 수동 입력입니다.
          </p>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-zinc-500">
                <tr>
                  <th className="py-2">날짜</th>
                  <th className="py-2">클릭</th>
                  <th className="py-2">애드센스 (USD)</th>
                  <th className="py-2">제휴 (원)</th>
                  <th className="py-2">세션당 가치</th>
                </tr>
              </thead>
              <tbody>
                {(data?.days ?? []).map((day) => (
                  <DayRow
                    key={`${day.date}:${day.adsenseUsd}:${day.affiliateKrw}`}
                    day={day}
                    fx={data?.fx ?? 1400}
                    busy={busy}
                    onSave={(patch) =>
                      mutate("/api/harvest/daily", {
                        method: "PUT",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ date: day.date, ...patch }),
                      })
                    }
                  />
                ))}
                {data?.days.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-zinc-500">
                      아직 기록이 없습니다. GSC가 연결되면 클릭이 먼저 채워집니다.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* 소급 수익화 대상 */}
        <section className="rounded-lg border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">소급 수익화 대상</h2>
          <p className="mt-1 text-xs text-zinc-500">
            2026-07-03 이전 발행 글에는 본문 광고가 없습니다. 클릭이 몰린 글부터 채웁니다. 적용은
            터미널에서:{" "}
            <code className="rounded bg-zinc-100 px-1 py-0.5 dark:bg-zinc-800">
              npx tsx scripts/harvest-monetize.ts --url=&lt;주소&gt; --apply
            </code>
          </p>
          {data && !data.adsenseConfigured && (
            <p className="mt-2 text-xs text-rose-600">
              애드센스 clientId/slot 설정이 없어 삽입할 광고 코드를 만들 수 없습니다.
            </p>
          )}
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-zinc-500">
                <tr>
                  <th className="py-2">글</th>
                  <th className="py-2">클릭(30일)</th>
                  <th className="py-2">발행일</th>
                  <th className="py-2">본문 광고</th>
                  <th className="py-2">적용</th>
                </tr>
              </thead>
              <tbody>
                {(data?.targets ?? []).map((t) => (
                  <tr key={t.page} className="border-t dark:border-zinc-800">
                    <td className="max-w-[22rem] truncate py-2">
                      <a
                        href={t.page}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sky-700 hover:underline dark:text-sky-400"
                      >
                        {t.page.replace(/^https?:\/\/[^/]+/, "")}
                      </a>
                    </td>
                    <td className="py-2 font-medium">{t.clicks}</td>
                    <td className="py-2 text-zinc-500">{t.publishedAt?.slice(0, 10) ?? "—"}</td>
                    <td className="py-2">
                      {t.adsExpected ? (
                        <span className="text-zinc-500">있을 것으로 추정</span>
                      ) : (
                        <span className="font-medium text-rose-600">없음(추정)</span>
                      )}
                    </td>
                    <td className="py-2 text-zinc-500">
                      {t.monetized
                        ? `광고 ${t.monetized.adsInserted} / CTA ${t.monetized.ctaInserted}`
                        : "—"}
                    </td>
                  </tr>
                ))}
                {data?.targets.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-zinc-500">
                      대상이 없습니다 (GSC 연결 확인).
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-zinc-50 px-3 py-2 dark:bg-zinc-800/60">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tabular-nums">{value}</div>
    </div>
  );
}

function DayRow({
  day,
  fx,
  busy,
  onSave,
}: {
  day: HarvestDay;
  fx: number;
  busy: boolean;
  onSave: (patch: { adsenseUsd?: number; affiliateKrw?: number }) => void;
}) {
  // 서버 값이 바뀌면 부모가 key를 바꿔 이 행을 새로 마운트한다(= 입력칸 초기화).
  // effect로 state를 되맞추는 것보다 안전하다 — 저장 직후 옛 값으로 덮이지 않는다.
  const [usd, setUsd] = useState(String(day.adsenseUsd));
  const [krw, setKrw] = useState(String(day.affiliateKrw));

  const value =
    day.clicks && day.clicks > 0
      ? (day.adsenseUsd * fx + day.affiliateKrw) / day.clicks
      : null;

  function commit() {
    const nextUsd = Number(usd);
    const nextKrw = Number(krw);
    if (!Number.isFinite(nextUsd) || nextUsd < 0) return;
    if (!Number.isFinite(nextKrw) || nextKrw < 0) return;
    if (nextUsd === day.adsenseUsd && nextKrw === day.affiliateKrw) return;
    onSave({ adsenseUsd: nextUsd, affiliateKrw: nextKrw });
  }

  return (
    <tr className="border-t dark:border-zinc-800">
      <td className="py-2 tabular-nums">{day.date}</td>
      <td className="py-2 tabular-nums text-zinc-500">{day.clicks ?? "—"}</td>
      <td className="py-2">
        <input
          value={usd}
          disabled={busy}
          onChange={(e) => setUsd(e.target.value)}
          onBlur={commit}
          className="w-24 rounded border px-2 py-1 text-sm tabular-nums dark:border-zinc-700 dark:bg-zinc-800"
        />
      </td>
      <td className="py-2">
        <input
          value={krw}
          disabled={busy}
          onChange={(e) => setKrw(e.target.value)}
          onBlur={commit}
          className="w-24 rounded border px-2 py-1 text-sm tabular-nums dark:border-zinc-700 dark:bg-zinc-800"
        />
      </td>
      <td className="py-2 font-medium tabular-nums">{won(value)}</td>
    </tr>
  );
}
