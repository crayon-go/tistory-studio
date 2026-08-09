"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

interface ServiceHealth {
  id: string;
  label: string;
  status: "ok" | "warn" | "down" | "off";
  detail: string;
  latencyMs?: number;
}

const STATUS_DOT: Record<ServiceHealth["status"], string> = {
  ok: "bg-emerald-500",
  warn: "bg-amber-400",
  down: "bg-red-500",
  off: "bg-zinc-300",
};

export function HealthIndicator() {
  const [services, setServices] = useState<ServiceHealth[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch("/api/health");
      const data = (await res.json()) as { services: ServiceHealth[]; fetchedAt: string };
      setServices(data.services);
      setFetchedAt(data.fetchedAt);
    } catch {
      // 실패 시 비워두기
    }
    setLoading(false);
  }

  useEffect(() => {
    let cancelled = false;
    fetch("/api/health")
      .then((res) => res.json())
      .then((data: { services: ServiceHealth[]; fetchedAt: string }) => {
        if (cancelled) return;
        setServices(data.services);
        setFetchedAt(data.fetchedAt);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const summary = (() => {
    if (loading) return { color: "bg-zinc-300", label: "확인 중" };
    const downs = services.filter((s) => s.status === "down").length;
    const warns = services.filter((s) => s.status === "warn").length;
    if (downs > 0) return { color: "bg-red-500", label: `${downs}개 장애` };
    if (warns > 0) return { color: "bg-amber-400", label: `${warns}개 경고` };
    return { color: "bg-emerald-500", label: "정상" };
  })();

  return (
    <div className="relative">
      <button
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
        title="외부 서비스 연결 상태"
      >
        <span className="flex items-center gap-1">
          {services.length > 0 ? (
            services.map((s) => (
              <span
                key={s.id}
                className={cn("h-2 w-2 rounded-full", STATUS_DOT[s.status])}
              />
            ))
          ) : (
            <span className={cn("h-2 w-2 rounded-full", summary.color)} />
          )}
        </span>
        <span className="text-zinc-600 dark:text-zinc-400">
          {loading ? "확인 중..." : summary.label}
        </span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-30 mt-2 w-80 rounded-lg border bg-white p-3 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">외부 서비스 상태</h3>
            <button
              onClick={load}
              disabled={loading}
              className="rounded-md p-1 text-zinc-500 hover:bg-zinc-100 disabled:opacity-50 dark:hover:bg-zinc-800"
              title="다시 확인"
            >
              <RefreshCw className={cn("h-3 w-3", loading && "animate-spin")} />
            </button>
          </div>
          <ul className="space-y-1.5">
            {services.map((s) => (
              <li key={s.id} className="flex items-start gap-2">
                <span
                  className={cn(
                    "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                    STATUS_DOT[s.status]
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium">{s.label}</span>
                    {s.latencyMs !== undefined && (
                      <span className="text-[10px] tabular-nums text-zinc-400">
                        {s.latencyMs}ms
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-500">{s.detail}</p>
                </div>
              </li>
            ))}
          </ul>
          {fetchedAt && (
            <p className="mt-2 border-t pt-2 text-[10px] text-zinc-400 dark:border-zinc-800">
              마지막 확인: {new Date(fetchedAt).toLocaleTimeString()}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
