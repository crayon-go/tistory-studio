// 팩트 시트 — 초안 생성 전에 주제 관련 '검증 가능한 사실'을 수집해 프롬프트에 주입한다.
//
// 배경(감사 확정): 과거 DRAFT_SYSTEM_PROMPT는 버전·가격·소요시간 같은 구체값과 1인칭
// 경험을 요구했고, 근거 주입 단계가 없어 학습 컷오프가 있는 모델이 수치를 창작했다
// (실증: draft 135가 구식 nvm 버전 단정, draft 110이 경험담 창작).
//
// 접근: 주제 엔티티의 공식 문서/저장소를 fetch해 최신 버전·요금 관련 문장을 추출한다.
// - 소스는 화이트리스트(공식 도메인)만 사용 — 임의 웹문서는 신뢰 불가
// - 수집 실패는 초안 생성을 막지 않는다 (fail-safe). 시트가 비면 프롬프트에
//   "검증된 수치가 없으니 구체 수치를 단정하지 말라"는 지시가 대신 들어간다.

import {
  CONTENT_POLICY_VERSION,
  type ContentEvidenceBundle,
  type EvidenceType,
} from "./content-policy";
import { userAgentTag } from "./brand";

export interface FactSheetEntry {
  id?: string;
  type?: EvidenceType;
  source: string;
  sourceUrl?: string | null;
  fact: string;
  excerpt?: string;
  retrievedAt?: string;
}

export interface FactSheet {
  entries: FactSheetEntry[];
  errors: string[];
  collectedAt?: string;
}

const FETCH_TIMEOUT = 6000;

// 엔티티별 공식 팩트 소스. fetch 결과에서 버전·요금 정보를 추출한다.
// npm 레지스트리·GitHub API는 구조화돼 있어 가장 신뢰도 높음.
interface FactSource {
  match: RegExp;
  fetchFacts: (fetchImpl: typeof fetch) => Promise<FactSheetEntry[]>;
}

const FACT_SOURCES: FactSource[] = [
  {
    match: /claude code/i,
    fetchFacts: (fetchImpl) => npmLatest("@anthropic-ai/claude-code", "Claude Code CLI", fetchImpl),
  },
  {
    match: /\bnode(\.js)?\b|npm|nvm/i,
    fetchFacts: async (fetchImpl) => {
      const out: FactSheetEntry[] = [];
      const res = await fetchJson<{ [k: string]: string }[]>("https://nodejs.org/dist/index.json", fetchImpl);
      if (Array.isArray(res) && res.length > 0) {
        const latest = res[0] as { version?: string; lts?: string | boolean };
        const lts = (res as { version?: string; lts?: string | boolean }[]).find((v) => v.lts);
        if (latest.version)
          out.push({ source: "nodejs.org/dist", fact: `Node.js 최신 버전: ${latest.version}` });
        if (lts?.version)
          out.push({
            source: "nodejs.org/dist",
            fact: `Node.js 현재 LTS: ${lts.version} (${String(lts.lts)})`,
          });
      }
      return out;
    },
  },
  {
    match: /ollama/i,
    fetchFacts: async (fetchImpl) => [
      ...(await githubLatestRelease("ollama/ollama", "Ollama", fetchImpl)),
      ...(await officialDocExcerpt("https://docs.ollama.com/download", "Ollama 공식 설치 문서", /install|download|macOS|Windows|Linux/i, fetchImpl)),
      ...(await officialDocExcerpt("https://docs.ollama.com/cli", "Ollama 공식 CLI·업데이트 문서", /update|upgrade|pull|version/i, fetchImpl)),
    ],
  },
  {
    match: /\bbun\b/i,
    fetchFacts: (fetchImpl) => githubLatestRelease("oven-sh/bun", "Bun", fetchImpl),
  },
  {
    match: /cursor/i,
    fetchFacts: async (fetchImpl) => [
      // Cursor는 공개 버전 API가 없음 — 요금 페이지 존재만 확인시켜 추측 서술을 막는다.
      ...(await pageExists("https://cursor.com/pricing", "Cursor 요금 페이지: cursor.com/pricing (요금은 이 페이지 기준으로만 언급)", fetchImpl)),
    ],
  },
  {
    match: /supabase/i,
    fetchFacts: (fetchImpl) => githubLatestRelease("supabase/supabase", "Supabase", fetchImpl),
  },
  {
    match: /homebrew/i,
    fetchFacts: (fetchImpl) => githubLatestRelease("Homebrew/brew", "Homebrew", fetchImpl),
  },
  {
    match: /python|pip\b|venv|conda/i,
    fetchFacts: async (fetchImpl) => {
      const res = await fetchJson<{ info?: { version?: string } }>("https://pypi.org/pypi/pip/json", fetchImpl);
      return res?.info?.version
        ? [{ source: "pypi.org", fact: `pip 최신 버전: ${res.info.version}` }]
        : [];
    },
  },
  {
    match: /vs\s*code|vscode|intellisense|extension\s*bisect|확장.*이등분/i,
    fetchFacts: async (fetchImpl) => (await Promise.all([
      officialDocExcerpt("https://code.visualstudio.com/docs/editing/intellisense", "VS Code IntelliSense 공식 문서", /IntelliSense|suggestion|completion|Ctrl\+Space/i, fetchImpl),
      officialDocExcerpt("https://code.visualstudio.com/docs/getstarted/keybindings", "VS Code 키보드 단축키 공식 문서", /keyboard|shortcut|keybinding|Ctrl\+Space/i, fetchImpl),
      officialDocExcerpt("https://code.visualstudio.com/blogs/2021/02/16/extension-bisect", "VS Code Extension Bisect 공식 문서", /Extension Bisect|extension|problem/i, fetchImpl),
    ])).flat(),
  },
  {
    match: /gemini/i,
    fetchFacts: async (fetchImpl) => (await Promise.all([
      officialDocExcerpt("https://gemini.google.com/advanced", "Google Gemini 공식 플랜 페이지", /plan|Google AI|Gemini|storage/i, fetchImpl),
      officialDocExcerpt("https://support.google.com/gemini/", "Google Gemini 공식 도움말", /Gemini|limit|availability|plan/i, fetchImpl),
    ])).flat(),
  },
];

export async function buildFactSheet(topic: {
  title: string;
  keyword: string | null;
}, options: { fetch?: typeof fetch } = {}): Promise<FactSheet> {
  const text = `${topic.title} ${topic.keyword ?? ""}`;
  const entries: FactSheetEntry[] = [];
  const errors: string[] = [];

  const matched = FACT_SOURCES.filter((s) => s.match.test(text)).slice(0, 3);
  for (const source of matched) {
    try {
      entries.push(...(await source.fetchFacts(options.fetch ?? fetch)));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  // 오늘 날짜는 항상 포함 — "글 작성 시점" 서술의 기준점.
  entries.push({
    id: "system-date",
    type: "SYSTEM_CONTEXT",
    source: "system",
    sourceUrl: null,
    fact: `오늘 날짜: ${new Date().toISOString().slice(0, 10)}`,
    retrievedAt: new Date().toISOString(),
  });
  return { entries: normalizeEntries(entries), errors, collectedAt: new Date().toISOString() };
}

// 팩트 시트를 초안 user prompt 섹션으로 포맷.
// 시트가 빈약하면(날짜뿐) 수치 창작 금지 지시를 강하게 넣는다.
export function formatFactSheet(sheet: FactSheet): string[] {
  const bundle = factSheetEvidenceBundle(sheet);
  const lines: string[] = [
    "",
    `<EVIDENCE_BUNDLE policy_version="${CONTENT_POLICY_VERSION}" collected_at="${bundle.collectedAt}">`,
  ];
  for (const entry of bundle.entries) {
    const url = entry.sourceUrl ? ` url="${entry.sourceUrl}"` : "";
    lines.push(
      `<${entry.type} id="${entry.id}" source="${entry.source}"${url} retrieved_at="${entry.retrievedAt}">`,
      `<FACT>${entry.fact}</FACT>`,
      ...(entry.excerpt ? [`<EXCERPT>${entry.excerpt}</EXCERPT>`] : []),
      `</${entry.type}>`
    );
  }
  lines.push(
    "</EVIDENCE_BUNDLE>",
    "",
    "근거 규칙: 가격·할당량·날짜·버전·소요시간·벤치마크는 OFFICIAL_SOURCE 또는 AUTHOR_EVIDENCE의 FACT에 있는 값만 씁니다. " +
      "'약', '대략'을 붙여도 근거 없는 숫자를 만들 수 없습니다. 1인칭 사용·측정·실패·성공 경험은 AUTHOR_EVIDENCE가 있을 때만 씁니다. " +
      "근거가 없으면 숫자와 경험담을 생략하고 독자가 공식 문서에서 확인할 항목을 안내합니다."
  );
  return lines;
}

export function factSheetEvidenceBundle(sheet: FactSheet): ContentEvidenceBundle {
  const collectedAt = sheet.collectedAt ?? new Date().toISOString();
  return {
    policyVersion: CONTENT_POLICY_VERSION,
    collectedAt,
    entries: normalizeEntries(sheet.entries, collectedAt).map((entry) => ({
      id: entry.id!,
      type: entry.type!,
      source: entry.source,
      sourceUrl: entry.sourceUrl ?? null,
      fact: entry.fact,
      excerpt: entry.excerpt,
      retrievedAt: entry.retrievedAt!,
    })),
  };
}

function normalizeEntries(entries: FactSheetEntry[], fallbackTime = new Date().toISOString()): FactSheetEntry[] {
  return entries.map((entry, index) => ({
    ...entry,
    id: entry.id ?? `official-${index + 1}`,
    type: entry.type ?? "OFFICIAL_SOURCE",
    sourceUrl: entry.sourceUrl === undefined
      ? (/^https?:\/\//.test(entry.source) ? entry.source : entry.source === "system" ? null : `https://${entry.source}`)
      : entry.sourceUrl,
    retrievedAt: entry.retrievedAt ?? fallbackTime,
  }));
}

// ── fetch 헬퍼 ──────────────────────────────────────────────

async function fetchJson<T>(url: string, fetchImpl: typeof fetch): Promise<T | null> {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    headers: { "User-Agent": userAgentTag() },
  });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function npmLatest(pkg: string, label: string, fetchImpl: typeof fetch): Promise<FactSheetEntry[]> {
  const res = await fetchJson<{ version?: string }>(
    `https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`,
    fetchImpl
  );
  return res?.version
    ? [{ source: `npmjs.com/${pkg}`, sourceUrl: `https://www.npmjs.com/package/${pkg}`, fact: `${label} 최신 버전: ${res.version}` }]
    : [];
}

async function githubLatestRelease(repo: string, label: string, fetchImpl: typeof fetch): Promise<FactSheetEntry[]> {
  const res = await fetchJson<{ tag_name?: string; published_at?: string }>(
    `https://api.github.com/repos/${repo}/releases/latest`,
    fetchImpl
  );
  if (!res?.tag_name) return [];
  const date = res.published_at ? ` (${res.published_at.slice(0, 10)} 릴리스)` : "";
  return [{ source: `github.com/${repo}`, sourceUrl: `https://github.com/${repo}/releases/latest`, fact: `${label} 최신 릴리스: ${res.tag_name}${date}` }];
}

async function pageExists(url: string, fact: string, fetchImpl: typeof fetch): Promise<FactSheetEntry[]> {
  const res = await fetchImpl(url, {
    method: "HEAD",
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  }).catch(() => null);
  return res?.ok ? [{ source: url, fact }] : [];
}

async function officialDocExcerpt(
  url: string,
  label: string,
  relevant: RegExp,
  fetchImpl: typeof fetch
): Promise<FactSheetEntry[]> {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    headers: { "User-Agent": userAgentTag() },
  });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  const text = stripHtml(await res.text());
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((item) => item.trim()).filter(Boolean);
  const excerpt = sentences.find((item) => relevant.test(item))?.slice(0, 500);
  if (!excerpt) throw new Error(`${url} relevant excerpt not found`);
  return [{ source: label, sourceUrl: url, fact: `${label}: ${excerpt}`, excerpt }];
}

function stripHtml(value: string): string {
  return value
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
