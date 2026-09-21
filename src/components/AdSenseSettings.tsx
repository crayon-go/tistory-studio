"use client";

import { useEffect, useRef, useState } from "react";

export default function AdSenseSettings() {
  const [clientId, setClientId] = useState("");
  const [slot, setSlot] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [pending, setPending] = useState<"GET" | "PUT" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  async function requestSettings(method: "GET" | "PUT") {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setPending(method);
    setError(null);
    setSaved(false);
    try {
      const response = await fetch("/api/settings", method === "PUT" ? {
        method,
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adsenseClientId: clientId.trim(), adsenseInArticleSlot: slot.trim() }),
      } : { cache: "no-store", signal: controller.signal });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(result.message ?? result.error ?? `HTTP ${response.status}`);
      if (typeof result.adsenseClientId !== "string" ||
        (result.adsenseInArticleSlot !== null && typeof result.adsenseInArticleSlot !== "string")) {
        throw new Error("광고 설정 응답을 확인할 수 없습니다.");
      }
      setClientId(result.adsenseClientId);
      setSlot(result.adsenseInArticleSlot ?? "");
      setLoaded(true);
      setSaved(method === "PUT");
    } catch (err) {
      if (!controller.signal.aborted) setError(`${method === "GET" ? "설정을 불러오지 못했습니다" : "설정을 저장하지 못했습니다"}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (requestRef.current === controller) requestRef.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  return (
    <details
      className="group rounded-lg border border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
      onToggle={(event) => {
        if (event.currentTarget.open && !loaded) void requestSettings("GET");
      }}
    >
      <summary className="cursor-pointer rounded-lg px-4 py-3 text-sm font-semibold text-zinc-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:text-zinc-300">
        본문 광고 설정
      </summary>
      <form
        className="space-y-4 border-t border-zinc-200 p-4 dark:border-zinc-800"
        aria-busy={pending !== null}
        onSubmit={(event) => {
          event.preventDefault();
          if (loaded) void requestSettings("PUT");
        }}
      >
        <p id="adsense-guidance" className="text-sm leading-6 text-zinc-600 dark:text-zinc-400">
          본인 애드센스에서 발급한 게시자 ID와 광고 단위를 함께 입력하세요. 기존 발행 글과 티스토리 자체 광고는 변경하지 않습니다.
        </p>
        <fieldset disabled={!loaded || pending !== null} className="grid min-w-0 gap-4 sm:grid-cols-2" aria-describedby="adsense-guidance adsense-reset">
          <legend className="sr-only">게시자와 본문 광고 단위</legend>
          <div className="min-w-0">
            <label htmlFor="adsense-client-id" className="mb-1.5 block text-sm font-medium">게시자 ID</label>
            <input
              id="adsense-client-id"
              name="adsenseClientId"
              value={clientId}
              onChange={(event) => { setClientId(event.target.value); setSaved(false); }}
              pattern="ca-pub-[0-9]{16}"
              title="ca-pub- 뒤에 숫자 16자리를 입력하세요."
              autoComplete="off"
              spellCheck={false}
              className="min-h-10 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 font-mono text-sm focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50 dark:border-zinc-700"
            />
            <p className="mt-1 text-xs text-zinc-500">ca-pub- 뒤 숫자 16자리</p>
          </div>
          <div className="min-w-0">
            <label htmlFor="adsense-slot" className="mb-1.5 block text-sm font-medium">광고 단위 ID (슬롯)</label>
            <input
              id="adsense-slot"
              name="adsenseInArticleSlot"
              value={slot}
              onChange={(event) => { setSlot(event.target.value); setSaved(false); }}
              pattern="[0-9]{6,12}"
              title="숫자 6~12자리를 입력하세요."
              inputMode="numeric"
              autoComplete="off"
              className="min-h-10 w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 font-mono text-sm focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50 dark:border-zinc-700"
            />
            <p className="mt-1 text-xs text-zinc-500">숫자 6~12자리</p>
          </div>
        </fieldset>
        <p id="adsense-reset" className="text-xs leading-5 text-zinc-500 dark:text-zinc-400">
          현재 적용되는 설정을 표시합니다. ID 형식만 검사하며 소유권이나 광고 단위의 소속은 확인하지 않습니다.
          두 값을 모두 비워 저장하면 본문 광고 삽입이 꺼집니다. 빈 값이 저장되며 환경변수 값으로 돌아가지 않습니다.
        </p>
        {error && <p role="alert" className="break-words text-sm text-red-700 dark:text-red-300">{error}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="submit"
            disabled={!loaded || pending !== null}
            className="min-h-10 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900"
          >
            {pending === "PUT" ? "저장 중..." : "저장"}
          </button>
          {!loaded && error && (
            <button type="button" disabled={pending !== null} onClick={() => void requestSettings("GET")} className="min-h-10 rounded-md px-3 text-sm underline focus-visible:outline-2 focus-visible:outline-blue-600 disabled:opacity-50">
              다시 불러오기
            </button>
          )}
          <span role="status" className="text-sm text-zinc-500 dark:text-zinc-400">
            {pending === "GET" ? "불러오는 중..." : saved ? "저장했습니다." : ""}
          </span>
        </div>
      </form>
    </details>
  );
}
