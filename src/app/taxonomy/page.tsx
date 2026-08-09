"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";

interface TaxonomyData {
  tags: { tag: string; count: number }[];
  categories: { category: string; count: number }[];
}

export default function TaxonomyPage() {
  const [data, setData] = useState<TaxonomyData | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/taxonomy")
      .then((res) => res.json())
      .then((next: TaxonomyData) => {
        if (!cancelled) setData(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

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
          <h1 className="text-sm font-semibold">태그·카테고리 정리</h1>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-6 py-6 lg:grid-cols-2">
        <section className="rounded-lg border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">태그 사용량</h2>
          <p className="mt-1 text-xs text-zinc-500">1회만 쓰인 태그는 통합 후보입니다.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            {(data?.tags ?? []).map((item) => (
              <span
                key={item.tag}
                className={`rounded-full px-2.5 py-1 text-xs ${
                  item.count === 1
                    ? "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
                    : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                }`}
              >
                {item.tag} · {item.count}
              </span>
            ))}
          </div>
        </section>

        <section className="rounded-lg border bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-base font-semibold">카테고리 균형</h2>
          <p className="mt-1 text-xs text-zinc-500">특정 카테고리에 치우치면 다음 주제 추천 시 균형을 맞추세요.</p>
          <div className="mt-4 space-y-2">
            {(data?.categories ?? []).map((item) => (
              <div key={item.category}>
                <div className="flex justify-between text-xs">
                  <span>{item.category}</span>
                  <span className="tabular-nums text-zinc-500">{item.count}</span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                  <div
                    className="h-full bg-sky-500"
                    style={{ width: `${Math.min(100, item.count * 8)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
