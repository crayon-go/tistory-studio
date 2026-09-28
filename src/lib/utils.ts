import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const DIFFICULTY_LABELS: Record<number, string> = {
  1: "⭐",
  2: "⭐⭐",
  3: "⭐⭐⭐",
};

// XML/HTML 특수문자 escape — markdown.ts(HTML), thumbnails.ts(SVG) 양쪽에서 사용.
export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// HTML escape — escapeXml과 동일하지만 의도 명확히 하려고 alias.
export const escapeHtml = escapeXml;

// 티스토리는 이미지 플레이스홀더의 alt를 escape 없이 alt="..."에 넣는다.
// 따옴표·꺾쇠가 남아 있으면 공개 HTML의 img 태그가 깨지므로 미리 뺀다.
export function sanitizeImageAlt(text: string): string {
  return text.replace(/["<>]/g, "").replace(/\s+/g, " ").trim();
}

// 문자열 길이 자르기 + ellipsis
export function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return max;
  return Math.min(max, Math.max(min, Math.floor(value)));
}
