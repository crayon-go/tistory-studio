"use client";

import { useEffect } from "react";
import Link from "next/link";

export default function ErrorPage({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-zinc-50 p-6 dark:bg-zinc-950">
      <div className="w-full max-w-md rounded-xl border border-red-200 bg-white p-6 text-center shadow-sm dark:border-red-900 dark:bg-zinc-900">
        <h1 className="text-lg font-bold">화면을 표시하지 못했습니다</h1>
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          일시적인 오류일 수 있습니다. 다시 시도해 주세요.
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <button
            type="button"
            onClick={unstable_retry}
            className="rounded-md bg-zinc-900 px-3 py-2 text-sm font-medium text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
          >
            다시 시도
          </button>
          <Link
            href="/"
            className="rounded-md border border-zinc-300 px-3 py-2 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            홈으로
          </Link>
        </div>
      </div>
    </main>
  );
}
