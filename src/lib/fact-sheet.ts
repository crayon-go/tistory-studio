// 팩트 시트 — 초안 생성 전에 주제 관련 '검증 가능한 사실'을 수집해 프롬프트에 주입한다.
//
// 배경(감사 확정): 과거 DRAFT_SYSTEM_PROMPT는 버전·가격·소요시간 같은 구체값과 1인칭
// 경험을 요구했고, 근거 주입 단계가 없어 학습 컷오프가 있는 모델이 수치를 창작했다
// (실증: draft 135가 구식 nvm 버전 단정, draft 110이 경험담 창작).
//
// 접근: 주제 엔티티의 공식 문서/저장소를 fetch해 버전 정보와 관련 원문을 추출한다.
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
  coverage?: FactSheetCoverageReceipt[];
  collectedAt?: string;
}

export interface FactSheetCoverageReceipt {
  // Exact requested URL and RegExp.toString() selector; the matching passage is retained.
  sourceUrl: string;
  selector: string;
  retrievedAt: string;
}

const FETCH_TIMEOUT = 6000;

// 엔티티별 공식 팩트 소스. 문서는 출처별 우선순위로 원문을 선택한다.
// npm 레지스트리·GitHub API는 구조화돼 있어 가장 신뢰도 높음.
interface FactSource {
  match: RegExp;
  fetchFacts: (fetchImpl: typeof fetch, errors: string[], coverage: FactSheetCoverageReceipt[]) => Promise<FactSheetEntry[]>;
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
    fetchFacts: (fetchImpl, errors, coverage) => officialDocs([
      ["https://code.visualstudio.com/docs/editing/intellisense", "VS Code IntelliSense 공식 문서", [
        /VS Code IntelliSense offers different types of completions/,
        /VS Code IntelliSense features are powered by a language service/,
        /"editor\.quickSuggestions":/, /"editor\.suggestOnTriggerCharacters":/,
        /You can trigger IntelliSense/, /If you find IntelliSense has stopped working/,
        /Visual Studio Code IntelliSense is provided/,
      ], 3300],
      ["https://code.visualstudio.com/docs/configure/keybindings", "VS Code 키보드 단축키 공식 문서", [
        /VS Code gives you precise control over when your keyboard shortcuts are enabled/,
        /Rules are evaluated from bottom to top/,
        /The first rule that matches both the key and when clause/,
        /VS Code keeps track of the keyboard shortcuts you have customized in the keybindings\.json file/,
        /To troubleshoot keyboard shortcut problems/, /Right-click.*Show Same Keybindings/,
        /You can then press your desired keyboard shortcut/,
      ], 1400],
      ["https://code.visualstudio.com/blogs/2021/02/16/extension-bisect", "VS Code Extension Bisect 공식 문서", [
        /Help: Start Extension Bisect/, /Keep in mind that extension bisect/,
        /Lastly, you might notice that bisect/,
      ], 800],
      ["https://code.visualstudio.com/docs/configure/settings", "VS Code 설정 공식 문서", [
        /VS Code stores setting values in a settings\.json file/,
        /You can also review and edit the settings\.json file directly/,
      ], 500],
    ], fetchImpl, errors, coverage),
  },
  {
    match: /\bgit\b.*\b(merge|rebase)\b|\b(merge|rebase)\b.*\bgit\b/i,
    fetchFacts: (fetchImpl, errors, coverage) => officialDocs([
      ["https://git-scm.com/book/en/v2/Git-Branching-Rebasing", "Pro Git: Rebasing", [
        /Do not rebase commits that exist outside your repository/,
        /When you rebase stuff/, /If you only ever rebase commits/,
        /Now, the snapshot pointed to/,
      ], 1600],
      ["https://git-scm.com/docs/git-merge", "Git merge reference", [
        /If all named commits are already ancestors of HEAD/,
        /A merge stops if/,
        /^Incorporates changes from the named commits/, /^With --ff,/, /^With --no-ff,/,
        /If there were uncommitted worktree changes present/,
        /^Resolve the conflicts\. Git will mark/,
      ], 1900],
      ["https://git-scm.com/docs/git-rebase", "Git rebase reference", [
        /You want to transplant the commits you made on topic/,
        /Update your branch to point to the final commit/,
        /^Transplant a series of commits/, /^If there is a merge conflict during this process/,
        /^Resolve the conflict\./, /^Stop the git rebase and return/,
        /^Abort the rebase operation and reset HEAD to the original branch/,
      ], 1900],
    ], fetchImpl, errors, coverage),
  },
  {
    match: /notebook\s*lm|노트북\s*lm/i,
    fetchFacts: (fetchImpl, errors, coverage) => officialDocs([
      ["https://support.google.com/gemininotebook/answer/16206563?hl=en", "NotebookLM / Gemini Notebook: Create a notebook", [
        /On your device, open/, /To create a new notebook, select/, /To add a source, in the pop-up window/,
        /Select the sources you want to upload/, /The .Chat. panel displays a generated summary/,
        /Each notebook is independent/,
      ], 800],
      ["https://support.google.com/gemininotebook/answer/16215270?hl=en", "NotebookLM / Gemini Notebook: Sources and summaries", [
        /If the source content is too short/,
        /^A source is a copy/, /Microsoft Word.*PDF files/, /Each source can contain/,
        /Ask for a summary of specific topics/, /Find an auto-generated summary/,
        /To get more focused summaries/, /To chat with a specific set of sources/,
        /PDFs uploaded through URLs/, /Avoid uploading documents/,
      ], 1800],
      ["https://support.google.com/gemininotebook/answer/16179559?hl=en", "NotebookLM / Gemini Notebook: Chat and citations", [
        /^To answer your questions and perform actions/, /To get the full quoted text/,
        /To navigate directly to the quote/, /To pin .* chat responses/,
        /When you save a response as a note/,
        /You can use .*agentic capabilities and advanced reasoning/,
        /You can use this chat experience with or without sources/,
        /These new functions are experimental/,
      ], 1400],
      ["https://support.google.com/gemininotebook/answer/16213268?hl=en", "NotebookLM / Gemini Notebook: Plan limits", [
        /^Gemini Notebook Standard.*Gemini Notebook in Plus/,
        /^Usage Limits \(Subject to Change\)/, /^Sources 50\/notebook/,
      ], 600],
      ["https://support.google.com/gemininotebook/answer/16262519?hl=en", "NotebookLM / Gemini Notebook: Notes support", [
        /mobile app does not support this feature at this time/,
        /Save a chat response to notes:/,
      ], 500],
    ], fetchImpl, errors, coverage),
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
  const coverage: FactSheetCoverageReceipt[] = [];

  const matched = FACT_SOURCES.filter((s) => s.match.test(text)).slice(0, 3);
  for (const source of matched) {
    try {
      entries.push(...(await source.fetchFacts(options.fetch ?? fetch, errors, coverage)));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { entries: normalizeEntries(entries), errors, coverage, collectedAt: new Date().toISOString() };
}

// 팩트 시트를 초안 user prompt 섹션으로 포맷.
// 제품 근거가 없어도 수치 창작 금지 지시는 유지한다.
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
      ...(entry.excerpt && entry.excerpt !== entry.fact ? [`<EXCERPT>${entry.excerpt}</EXCERPT>`] : []),
      `</${entry.type}>`
    );
  }
  lines.push(
    "</EVIDENCE_BUNDLE>",
    "",
    "근거 규칙: 가격·할당량·날짜·버전·소요시간·벤치마크는 OFFICIAL_SOURCE 또는 AUTHOR_EVIDENCE의 FACT에 있는 값만 씁니다. " +
      "'약', '대략'을 붙여도 근거 없는 숫자를 만들 수 없습니다. 1인칭 사용·측정·실패·성공 경험은 AUTHOR_EVIDENCE가 있을 때만 씁니다. " +
      "SYSTEM_CONTEXT는 작성 시점 참고이며 제품의 출시일·가격·버전 근거가 아닙니다. " +
      "근거가 없으면 숫자와 경험담을 생략하고 독자가 공식 문서에서 확인할 항목을 안내합니다. " +
      "공식 사실을 쓸 때는 제공된 source URL로 직접 연결하세요. URL이나 구체적인 결과를 만들지 마세요."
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
    type: entry.type ?? (entry.source === "system" ? "SYSTEM_CONTEXT" : "OFFICIAL_SOURCE"),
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
  return res?.ok ? [{ source: url, type: "SYSTEM_CONTEXT", fact: `${fact} (HEAD 접근 확인만 수행; 가격·플랜 내용 미검증)` }] : [];
}

async function officialDocs(
  sources: [url: string, label: string, relevant: RegExp[], maxChars: number][],
  fetchImpl: typeof fetch,
  errors: string[],
  coverage: FactSheetCoverageReceipt[]
): Promise<FactSheetEntry[]> {
  const results = await Promise.allSettled(sources.map(async ([url, label, relevant, maxChars]) => {
    const missing: string[] = [];
    const satisfied: FactSheetCoverageReceipt[] = [];
    const entries = await officialDocExcerpt(url, label, relevant, fetchImpl, maxChars, missing, satisfied);
    return { entries, missing, satisfied };
  }));
  return results.flatMap((result, index) => {
    if (result.status === "fulfilled") {
      errors.push(...result.value.missing);
      coverage.push(...result.value.satisfied);
      return result.value.entries;
    }
    errors.push(`${sources[index][0]}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
    return [];
  });
}

async function officialDocExcerpt(
  url: string,
  label: string,
  relevant: RegExp | RegExp[],
  fetchImpl: typeof fetch,
  maxChars = 1200,
  missing?: string[],
  coverage?: FactSheetCoverageReceipt[]
): Promise<FactSheetEntry[]> {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
    headers: { "User-Agent": userAgentTag() },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
  const html = (await res.text())
    .replace(/<!--[^]*?-->/g, "")
    .replace(/<(script|style|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const content = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1]
    ?? html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? html;
  const paragraphs = [...content.matchAll(/<(tr|p|li|pre)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map((match) => stripHtml(match[2])).filter((text) => text.length >= 30);
  const selected: string[] = [];
  const retrievedAt = new Date().toISOString();
  // Each selector in officialDocs is mandatory; partial receipts must not imply full coverage.
  for (const pattern of Array.isArray(relevant) ? relevant : [relevant]) {
    const paragraph = paragraphs.find((text) => pattern.test(text));
    if (!paragraph) {
      missing?.push(`${url} missing critical selector: ${pattern}`);
    } else if (selected.includes(paragraph)) {
      coverage?.push({ sourceUrl: url, selector: String(pattern), retrievedAt });
    } else if ([...selected, paragraph].join("\n\n").length <= maxChars) {
      selected.push(paragraph);
      coverage?.push({ sourceUrl: url, selector: String(pattern), retrievedAt });
    } else {
      missing?.push(`${url} critical selector exceeds excerpt budget (${maxChars}): ${pattern}`);
    }
  }
  if (!selected.length) {
    if (missing) return [];
    throw new Error(`${url} relevant excerpt not found`);
  }
  const excerpt = selected.join("\n\n");
  return [{ source: label, sourceUrl: res.url || url, fact: excerpt, excerpt, retrievedAt }];
}

function stripHtml(value: string): string {
  return value
    .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/?(?:tr|th|td|p|li|pre|div|ul|ol)\b[^>]*>|<br\s*\/?\s*>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|quot|apos|lt|gt);/gi, (entity, code: string) => {
      if (code.startsWith("#")) {
        const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
        return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
      }
      return ({ nbsp: " ", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" } as Record<string, string>)[code.toLowerCase()] ?? entity;
    })
    .replace(/\s+/g, " ")
    .trim();
}
