// 카테고리별 색상 매핑.
// UI(Tailwind 클래스)와 SVG/이미지 합성(hex) 양쪽에서 사용 → 한 곳에서 관리.
//
// 카테고리 추가 시 여기만 수정하면 메인 페이지·썸네일 양쪽 자동 반영.

export interface CategoryUiStyle {
  bar: string; // 좌측 강조 띠 (Tailwind bg-*)
  badge: string; // 카운트/모델 뱃지 (Tailwind bg + text)
  bg: string; // 헤더 배경 (Tailwind)
  text: string; // 헤더 텍스트 (Tailwind)
  cardBorder: string; // 카드 좌측 테두리 (Tailwind)
}

export interface CategoryHex {
  // SVG·이미지 합성용 16진수 색상
  from: string; // 그라디언트 시작
  to: string; // 그라디언트 끝
}

export interface CategoryDefinition {
  match: (c: string) => boolean;
  ui: CategoryUiStyle;
  hex: CategoryHex;
}

export const CATEGORY_OPTIONS = [
  "AI & LLM/Claude · Anthropic",
  "AI & LLM/ChatGPT · OpenAI",
  "AI & LLM/프롬프트 엔지니어링",
  "AI & LLM/AI 도구 리뷰",
  "AI & LLM/AI 활용 사례",
  "개발 & 기술/개발 환경",
  "개발 & 기술/DevOps · 인프라",
  "개발 & 기술/데이터베이스",
  "개발 & 기술/컴퓨터 비전",
  "개발 & 기술/로보틱스",
  "개발 & 기술/기타 언어",
  "IT 트렌드 & 뉴스/기술 뉴스",
  "IT 트렌드 & 뉴스/컨퍼런스 · 행사",
] as const;

// 매칭 우선순위 = 배열 순서. 더 구체적인 카테고리가 앞에 와야 함.
const CATEGORIES: CategoryDefinition[] = [
  {
    match: (c) => c.startsWith("AI & LLM/Claude"),
    ui: {
      bar: "bg-violet-500",
      badge: "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200",
      bg: "bg-violet-50 dark:bg-violet-950/30",
      text: "text-violet-900 dark:text-violet-200",
      cardBorder: "border-l-violet-400 dark:border-l-violet-700",
    },
    hex: { from: "#8b5cf6", to: "#6366f1" },
  },
  {
    match: (c) => c.startsWith("AI & LLM/ChatGPT") || c.startsWith("AI & LLM/OpenAI"),
    ui: {
      bar: "bg-teal-500",
      badge: "bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200",
      bg: "bg-teal-50 dark:bg-teal-950/30",
      text: "text-teal-900 dark:text-teal-200",
      cardBorder: "border-l-teal-400 dark:border-l-teal-700",
    },
    hex: { from: "#14b8a6", to: "#06b6d4" },
  },
  {
    match: (c) => c.startsWith("AI & LLM/프롬프트"),
    ui: {
      bar: "bg-fuchsia-500",
      badge: "bg-fuchsia-100 text-fuchsia-800 dark:bg-fuchsia-900/40 dark:text-fuchsia-200",
      bg: "bg-fuchsia-50 dark:bg-fuchsia-950/30",
      text: "text-fuchsia-900 dark:text-fuchsia-200",
      cardBorder: "border-l-fuchsia-400 dark:border-l-fuchsia-700",
    },
    hex: { from: "#d946ef", to: "#a855f7" },
  },
  {
    match: (c) => c.startsWith("AI & LLM/AI 도구"),
    ui: {
      bar: "bg-pink-500",
      badge: "bg-pink-100 text-pink-800 dark:bg-pink-900/40 dark:text-pink-200",
      bg: "bg-pink-50 dark:bg-pink-950/30",
      text: "text-pink-900 dark:text-pink-200",
      cardBorder: "border-l-pink-400 dark:border-l-pink-700",
    },
    hex: { from: "#ec4899", to: "#f43f5e" },
  },
  {
    match: (c) => c.startsWith("AI & LLM/AI 활용"),
    ui: {
      bar: "bg-rose-500",
      badge: "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-200",
      bg: "bg-rose-50 dark:bg-rose-950/30",
      text: "text-rose-900 dark:text-rose-200",
      cardBorder: "border-l-rose-400 dark:border-l-rose-700",
    },
    hex: { from: "#f43f5e", to: "#fb923c" },
  },
  {
    match: (c) => c.startsWith("AI & LLM"),
    ui: {
      bar: "bg-purple-500",
      badge: "bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-200",
      bg: "bg-purple-50 dark:bg-purple-950/30",
      text: "text-purple-900 dark:text-purple-200",
      cardBorder: "border-l-purple-400 dark:border-l-purple-700",
    },
    hex: { from: "#a855f7", to: "#7c3aed" },
  },
  {
    match: (c) => c.startsWith("개발 & 기술") || c.startsWith("개발"),
    ui: {
      bar: "bg-sky-500",
      badge: "bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-200",
      bg: "bg-sky-50 dark:bg-sky-950/30",
      text: "text-sky-900 dark:text-sky-200",
      cardBorder: "border-l-sky-400 dark:border-l-sky-700",
    },
    hex: { from: "#0ea5e9", to: "#3b82f6" },
  },
  {
    match: (c) => c.startsWith("IT 트렌드"),
    ui: {
      bar: "bg-emerald-500",
      badge: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200",
      bg: "bg-emerald-50 dark:bg-emerald-950/30",
      text: "text-emerald-900 dark:text-emerald-200",
      cardBorder: "border-l-emerald-400 dark:border-l-emerald-700",
    },
    hex: { from: "#10b981", to: "#06b6d4" },
  },
  {
    match: (c) => c.startsWith("일상"),
    ui: {
      bar: "bg-amber-500",
      badge: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200",
      bg: "bg-amber-50 dark:bg-amber-950/30",
      text: "text-amber-900 dark:text-amber-200",
      cardBorder: "border-l-amber-400 dark:border-l-amber-700",
    },
    hex: { from: "#f59e0b", to: "#ef4444" },
  },
];

const DEFAULT: CategoryDefinition = {
  match: () => true,
  ui: {
    bar: "bg-zinc-400",
    badge: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
    bg: "bg-zinc-50 dark:bg-zinc-900/40",
    text: "text-zinc-700 dark:text-zinc-300",
    cardBorder: "border-l-zinc-300 dark:border-l-zinc-700",
  },
  hex: { from: "#475569", to: "#1e293b" },
};

function findCategory(category: string): CategoryDefinition {
  return CATEGORIES.find((c) => c.match(category)) ?? DEFAULT;
}

export function categoryUiStyle(category: string): CategoryUiStyle {
  return findCategory(category).ui;
}

export function categoryHex(category: string): CategoryHex {
  return findCategory(category).hex;
}

// "AI & LLM/Claude · Anthropic" → "Claude · Anthropic"
export function subCategory(category: string): string {
  const idx = category.indexOf("/");
  return idx >= 0 ? category.slice(idx + 1) : category;
}
