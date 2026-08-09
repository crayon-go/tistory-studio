"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { FailuresTable } from "@/components/OpsTables";
import type { FailureRow, FailuresResponse } from "@/lib/ops-types";
import { publishFailureGuides } from "@/lib/publish-failure";

export default function OpsFailuresPage() {
  const [rows, setRows] = useState<FailureRow[]>([]);
  const [types, setTypes] = useState<{ type: string; count: number }[]>([]);
  const [typeFilter, setTypeFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams({ limit: "200" });
    if (typeFilter) params.set("type", typeFilter);
    fetch(`/api/ops/publish-failures?${params.toString()}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<FailuresResponse>;
      })
      .then((result) => {
        if (cancelled) return;
        setRows(result.failures);
        setTypes(result.types);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [typeFilter]);

  function changeTypeFilter(value: string) {
    setLoading(true);
    setTypeFilter(value);
  }

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950">
      <header className="border-b bg-white dark:border-zinc-800 dark:bg-zinc-900">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <Link href="/ops" className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800">
              <ArrowLeft className="h-4 w-4" /> Ops
            </Link>
            <span className="text-xs text-zinc-400">|</span>
            <h1 className="text-sm font-semibold">발행 실패 이력</h1>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl space-y-5 px-6 py-6">
        {error && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">{error}</div>}
        <section className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
          {publishFailureGuides().map((guide) => (
            <div key={guide.type} className="rounded-lg border bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
              <div className="font-semibold">{guide.label}</div>
              <p className="mt-1 text-zinc-500 dark:text-zinc-400">{guide.detail}</p>
              <p className="mt-2 rounded-md bg-zinc-50 px-2 py-1 text-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">{guide.nextAction}</p>
            </div>
          ))}
        </section>
        <FailuresTable
          rows={rows}
          types={types}
          typeFilter={typeFilter}
          loading={loading}
          onTypeFilter={changeTypeFilter}
        />
      </main>
    </div>
  );
}
