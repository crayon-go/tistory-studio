import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { topicPriorityLabel } from "@/lib/content-analysis";
import type { TopicRow } from "@/lib/topic-types";

export interface StudioOpsSummary {
  usage: {
    feature: string;
    calls: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_create_tokens: number;
  }[];
  failures: {
    id: number;
    draft_id: number;
    title: string | null;
    error: string;
    failed_at: string;
  }[];
  jobs: { status: string; count: number }[];
}

export interface DailyReport {
  headline: string;
  counts: { queued: number; review: number; ready: number; scheduled: number; recentFailures: number };
  upcoming: { title: string | null; scheduled_at: string }[];
  failures: { title: string | null; failure_type: string; error: string }[];
  experiments: { opportunity_type: string | null; count: number; avgScore: number | null; avgBodyLen: number | null; avgH2: number | null }[];
}

export interface StudioPlan {
  today: { topic: TopicRow; score: number }[];
  reviewCount: number;
  queuedCount: number;
  readyCount: number;
  scheduledCount: number;
  publishedCount: number;
}

export function StudioCommandCenter({
  plan,
  ops,
  report,
}: {
  plan: StudioPlan;
  ops: StudioOpsSummary | null;
  report: DailyReport | null;
}) {
  const runningJobs = ops?.jobs.find((job) => job.status === "running")?.count ?? 0;
  const recentFailures = ops?.failures.length ?? 0;
  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="bg-gradient-to-br from-zinc-950 via-zinc-900 to-emerald-950 px-5 py-6 text-white sm:px-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-semibold uppercase tracking-[0.2em] text-emerald-300">Today Command</p>
            <h2 className="mt-2 text-3xl font-black tracking-tight sm:text-4xl">오늘 처리할 콘텐츠</h2>
            <p className="mt-2 max-w-2xl text-sm leading-6 text-zinc-300">
              검수 중인 글을 먼저 끝내고, 수익화 점수가 높은 후보를 이어서 생성합니다.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:min-w-[520px]">
            <MetricCard label="검수" value={plan.reviewCount} tone="blue" />
            <MetricCard label="발행대기" value={plan.readyCount} tone="emerald" />
            <MetricCard label="예약" value={plan.scheduledCount} tone="violet" />
            <MetricCard label="후보" value={plan.queuedCount} tone="amber" />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-4 p-5 lg:grid-cols-[1.3fr_0.7fr]">
        <div>
          <div className="mb-3 flex items-center justify-between">
            <h3 className="flex items-center gap-2 text-lg font-bold text-zinc-900 dark:text-zinc-100">
              <CalendarDays className="h-5 w-5 text-emerald-500" /> 오늘 추천 TOP 3
            </h3>
            <span className="text-sm text-zinc-500">전략 점수 반영</span>
          </div>
          <div className="space-y-2">
            {plan.today.length === 0 ? (
              <div className="rounded-xl border border-dashed border-zinc-300 p-5 text-sm text-zinc-500 dark:border-zinc-700">
                처리할 후보가 없습니다. 전체 새로고침으로 새 주제를 추천받으세요.
              </div>
            ) : (
              plan.today.map((item, index) => (
                <div key={item.topic.id} className="flex items-start gap-3 rounded-xl bg-zinc-50 p-3 dark:bg-zinc-800/70">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-sm font-black text-white">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="line-clamp-2 text-sm font-bold text-zinc-900 dark:text-zinc-100">{item.topic.title}</div>
                    <div className="mt-1 flex flex-wrap gap-1.5 text-xs text-zinc-500">
                      <span>{topicPriorityLabel(item.score)}</span>
                      <span>점수 {item.score}</span>
                      {item.topic.opportunity_type && <span>{item.topic.opportunity_type}</span>}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
        <div className="rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="text-lg font-bold text-zinc-900 dark:text-zinc-100">운영 신호</h3>
          <div className="mt-4 grid grid-cols-2 gap-3">
            <StatusTile label="실행 중 작업" value={runningJobs} />
            <StatusTile label="최근 실패" value={recentFailures} danger={recentFailures > 0} />
            <StatusTile label="발행 완료" value={plan.publishedCount} />
            <StatusTile label="전체 진행" value={plan.publishedCount + plan.scheduledCount} />
          </div>
          <Link href="/ops" className="mt-4 inline-flex min-h-10 w-full items-center justify-center rounded-lg bg-zinc-950 px-3 py-2 text-sm font-semibold text-white hover:bg-zinc-800 dark:bg-white dark:text-zinc-950 dark:hover:bg-zinc-200">
            운영 상세 보기
          </Link>
        </div>
      </div>
      {report && (
        <div className="border-t border-zinc-200 p-5 dark:border-zinc-800">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="rounded-xl bg-emerald-50 p-4 dark:bg-emerald-950/40">
              <div className="text-xs font-semibold uppercase tracking-[0.18em] text-emerald-700 dark:text-emerald-300">Daily Report</div>
              <div className="mt-2 text-base font-black text-emerald-950 dark:text-emerald-100">{report.headline}</div>
              <div className="mt-2 text-sm text-emerald-800 dark:text-emerald-200">
                후보 {report.counts.queued} · 검수 {report.counts.review} · 예약 {report.counts.scheduled}
              </div>
            </div>
            <div className="rounded-xl bg-zinc-50 p-4 dark:bg-zinc-800/70">
              <div className="text-sm font-bold text-zinc-900 dark:text-zinc-100">다가오는 예약</div>
              {report.upcoming.length === 0 ? (
                <p className="mt-2 text-sm text-zinc-500">예약된 글이 없습니다.</p>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {report.upcoming.slice(0, 2).map((item) => (
                    <div key={`${item.title}-${item.scheduled_at}`} className="text-sm text-zinc-600 dark:text-zinc-300">
                      <span className="font-semibold">{new Date(item.scheduled_at).toLocaleDateString()}</span> · {item.title}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="rounded-xl bg-zinc-50 p-4 dark:bg-zinc-800/70">
              <div className="text-sm font-bold text-zinc-900 dark:text-zinc-100">실험 학습</div>
              {report.experiments.length === 0 ? (
                <p className="mt-2 text-sm text-zinc-500">실험 로그가 아직 없습니다.</p>
              ) : (
                <div className="mt-2 space-y-1.5">
                  {report.experiments.slice(0, 2).map((item) => (
                    <div key={item.opportunity_type ?? "unknown"} className="text-sm text-zinc-600 dark:text-zinc-300">
                      <span className="font-semibold">{item.opportunity_type ?? "기존 글"}</span> · {item.count}개 · 평균 H2 {item.avgH2 ? item.avgH2.toFixed(1) : "-"}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function MetricCard({ label, value, tone }: { label: string; value: number; tone: "blue" | "emerald" | "violet" | "amber" }) {
  const tones = {
    blue: "bg-blue-500/15 text-blue-100 ring-blue-400/30",
    emerald: "bg-emerald-500/15 text-emerald-100 ring-emerald-400/30",
    violet: "bg-violet-500/15 text-violet-100 ring-violet-400/30",
    amber: "bg-amber-500/15 text-amber-100 ring-amber-400/30",
  } as const;
  return (
    <div className={`rounded-xl p-3 ring-1 ${tones[tone]}`}>
      <div className="text-xs font-semibold text-white/70">{label}</div>
      <div className="mt-1 text-2xl font-black tabular-nums">{value}</div>
    </div>
  );
}

function StatusTile({ label, value, danger }: { label: string; value: number; danger?: boolean }) {
  return (
    <div className={`rounded-lg p-3 ${danger ? "bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-100" : "bg-zinc-50 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"}`}>
      <div className="text-xs font-medium opacity-70">{label}</div>
      <div className="mt-1 text-xl font-black tabular-nums">{value}</div>
    </div>
  );
}
