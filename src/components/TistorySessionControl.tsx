"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { KeyRound, X } from "lucide-react";

interface CredentialStatus {
  saved: boolean;
  id: string | null;
}

interface LoginStatus {
  hasCredentials: boolean;
  id: string | null;
  cooldownMs: number | null; // null = 잠금(수동 필요)
  locked: boolean;
  running: boolean;
}

interface LoginResult {
  ok: boolean;
  code: string;
  message: string;
}

function cooldownLabel(ms: number | null): string | null {
  if (ms === null) return "잠금 (수동 로그인 필요)";
  if (ms <= 0) return null;
  const min = Math.ceil(ms / 60_000);
  return `${min}분 후 재시도 가능`;
}

export function TistorySessionControl() {
  const [open, setOpen] = useState(false);
  const [cred, setCred] = useState<CredentialStatus | null>(null);
  const [login, setLogin] = useState<LoginStatus | null>(null);
  const [idInput, setIdInput] = useState("");
  const [pwInput, setPwInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [relogging, setRelogging] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const [credRes, loginRes] = await Promise.all([
        fetch("/api/tistory-credentials", { cache: "no-store" }),
        fetch("/api/tistory-login", { cache: "no-store" }),
      ]);
      setCred((await credRes.json()) as CredentialStatus);
      setLogin((await loginRes.json()) as LoginStatus);
    } catch {
      // 무시 — 다음 열람 시 재시도
    }
  }, []);

  // 마운트 시 + 패널 열릴 때 최신 상태 갱신. setState는 fetch 이후(비동기 콜백)에서만
  // 일어나므로 렌더 캐스케이드가 아니다.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [open, refresh]);

  // 바깥 클릭 시 닫기
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const saved = cred?.saved ?? false;
  const locked = login?.locked ?? false;
  const cooldown = cooldownLabel(login?.cooldownMs ?? 0);
  // 상태 점 색: 초록(자격증명 저장·정상), 앰버(잠금/쿨다운/진행), 회색(자격증명 없음)
  const dotTone = !saved ? "bg-zinc-400" : locked || cooldown || login?.running ? "bg-amber-500" : "bg-emerald-500";

  async function saveCredentials() {
    if (!idInput.trim() || !pwInput) {
      setMessage({ tone: "err", text: "아이디와 비밀번호를 모두 입력하세요." });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch("/api/tistory-credentials", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: idInput.trim(), password: pwInput }),
      });
      const data = (await res.json()) as { saved?: boolean; message?: string };
      if (!res.ok) throw new Error(data.message ?? `HTTP ${res.status}`);
      setPwInput(""); // 저장 즉시 메모리에서 비움
      setIdInput("");
      setMessage({ tone: "ok", text: "자격증명을 저장했습니다." });
      await refresh();
    } catch (e) {
      setMessage({ tone: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  }

  async function deleteCredentials() {
    if (!confirm("저장된 티스토리 자격증명을 삭제할까요?")) return;
    setMessage(null);
    try {
      await fetch("/api/tistory-credentials", { method: "DELETE", headers: { "Content-Type": "application/json" } });
      setMessage({ tone: "ok", text: "자격증명을 삭제했습니다." });
      await refresh();
    } catch (e) {
      setMessage({ tone: "err", text: e instanceof Error ? e.message : String(e) });
    }
  }

  async function reloginNow() {
    setRelogging(true);
    setMessage(null);
    try {
      const res = await fetch("/api/tistory-login", { method: "POST", headers: { "Content-Type": "application/json" } });
      const data = (await res.json()) as LoginResult;
      const tone = data.ok ? "ok" : data.code === "captcha" || data.code === "two-factor" ? "warn" : "err";
      setMessage({ tone, text: data.message });
      await refresh();
    } catch (e) {
      setMessage({ tone: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRelogging(false);
    }
  }

  const reloginDisabled = relogging || !saved || locked || Boolean(cooldown) || Boolean(login?.running);

  return (
    <div className="relative" ref={panelRef}>
      <button
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-3.5 py-2 text-sm font-medium hover:bg-zinc-50 dark:hover:bg-zinc-800 ${
          saved && !locked && !cooldown ? "border-emerald-300 dark:border-emerald-900" : "border-zinc-300 dark:border-zinc-700"
        }`}
        title="티스토리 로그인 세션 관리"
      >
        <span className={`h-1.5 w-1.5 rounded-full ${dotTone}`} />
        <KeyRound className="h-3.5 w-3.5" /> 티스토리 세션
      </button>

      {open && (
        <div className="absolute right-0 z-50 mt-2 w-80 rounded-lg border border-zinc-200 bg-white p-4 shadow-xl dark:border-zinc-800 dark:bg-zinc-900">
          <div className="mb-3 flex items-center justify-between">
            <h3 className="text-base font-bold text-zinc-900 dark:text-zinc-50">티스토리 로그인</h3>
            <button onClick={() => setOpen(false)} className="text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200">
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* 저장된 자격증명 */}
          <div className="mb-3 flex items-center justify-between rounded-md border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700">
            {saved ? (
              <>
                <span className="min-w-0 flex-1 truncate text-zinc-700 dark:text-zinc-200">
                  저장됨: <span className="font-semibold">{cred?.id}</span>
                </span>
                <button
                  onClick={deleteCredentials}
                  className="ml-2 shrink-0 rounded-md border border-red-300 px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950"
                >
                  자격증명 삭제
                </button>
              </>
            ) : (
              <span className="text-zinc-500">저장된 자격증명이 없습니다.</span>
            )}
          </div>

          {/* 입력 */}
          <input
            type="text"
            value={idInput}
            onChange={(e) => setIdInput(e.target.value)}
            placeholder="카카오 아이디/이메일"
            autoComplete="username"
            className="mb-2 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-800"
          />
          <input
            type="password"
            value={pwInput}
            onChange={(e) => setPwInput(e.target.value)}
            placeholder={saved ? "비밀번호 변경 시에만 입력" : "비밀번호"}
            autoComplete="new-password"
            className="mb-2 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-800"
          />
          <button
            onClick={saveCredentials}
            disabled={saving}
            className="mb-2 w-full rounded-md border border-zinc-300 px-3 py-2 text-sm font-medium hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
          >
            {saving ? "저장 중..." : saved ? "자격증명 업데이트" : "자격증명 저장"}
          </button>
          <p className="mb-3 text-[11px] leading-relaxed text-zinc-500">
            비밀번호는 암호화되어 로컬에만 저장되며, 저장 후 화면·로그에 다시 표시되지 않습니다.
          </p>

          {message && (
            <div
              className={`mb-3 rounded-md px-3 py-2 text-[11px] ${
                message.tone === "ok"
                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                  : message.tone === "warn"
                    ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                    : "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300"
              }`}
            >
              {message.text}
            </div>
          )}

          <div className="border-t border-zinc-200 pt-3 dark:border-zinc-800">
            <button
              onClick={reloginNow}
              disabled={reloginDisabled}
              className="w-full rounded-md bg-indigo-50 px-3 py-2.5 text-sm font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50 dark:bg-indigo-950/50 dark:text-indigo-300 dark:hover:bg-indigo-950"
            >
              {relogging ? "로그인 중..." : "지금 재로그인"}
            </button>
            {cooldown && <p className="mt-1.5 text-center text-[11px] text-amber-600 dark:text-amber-400">{cooldown}</p>}
            {!saved && <p className="mt-1.5 text-center text-[11px] text-zinc-500">먼저 자격증명을 저장하세요.</p>}
          </div>
        </div>
      )}
    </div>
  );
}
