import { anthropic, DRAFT_MODEL_ID, DRAFT_OUTPUT_CONFIG } from "./anthropic";
import { pickXmlTag } from "./llm-output";

// AI가 생성한 블로그 본문에서 "AI 티"(번역투·결말 공식·hype 어휘·접속사 남발 등)를
// 제거하는 윤문 단계. /humanize-korean 스킬의 quick-rules.md(v2.0) 룰북을 시스템
// 프롬프트로 옮겨, 한 번의 Bedrock 호출로 탐지·윤문을 끝낸다.
//
// 중요: 이 프로젝트의 초안은 표·체크리스트·TL;DR 인용블록·ASCII 다이어그램·코드 블록을
// 의도적으로 넣도록 설계돼 있다(DRAFT_SYSTEM_PROMPT의 "시각화 적극 활용"). quick-rules의
// 시각요소 제거 규칙(C-5 이모지·J-1 강조·J-2 따옴표·J-3 불릿)은 "칼럼·리포트" 전용이라
// 블로그에는 적용하지 않는다. 마크다운 구조는 100% 보존하고, 산문 문장의 AI 티만 손본다.

export interface HumanizeResult {
  // 윤문된 본문. 롤백된 경우 원본과 동일.
  body_md: string;
  // 원본 대비 문자 변경률(0~1).
  changeRate: number;
  // 변경률 가드(50% 초과)로 원본을 되돌렸는지.
  rolledBack: boolean;
  // 자체검증 결과 — 의미 보존 위반·잔존 S1 패턴이 발견됐는지.
  selfCheckPassed: boolean;
  selfCheckNotes: string[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  };
}

const HUMANIZE_MAX_TOKENS = 24000;

// 변경률 50% 초과 시 강제 롤백 (quick-rules 과윤문 가드).
const CHANGE_RATE_HARD_LIMIT = 0.5;

const HUMANIZE_SYSTEM_PROMPT = `당신은 AI가 쓴 한국어 블로그 글에서 "AI 티"를 제거하는 윤문 전문가입니다. 내용·사실·주장·수치·인용·코드는 한 글자도 바꾸지 않고, 문체·리듬·표현만 사람이 쓴 것처럼 자연스럽게 다듬습니다.

## 최상위 불문율
- **의미 불변**: 사실·주장·인과관계·순서를 절대 바꾸지 않는다. 문장을 합치거나 나눠도 의미는 동일해야 한다.
- **Do-NOT (탐지·윤문 모두 제외)**: 고유명사·제품명·모델명·기관명, 수치·날짜·단위, 큰따옴표 안 직접 인용, 영어 약어(LLM·GPU·MCP·API 등 업계 표준).
- **마크다운 구조 100% 보존**: 표(\`|...|\`), 체크리스트(\`- [ ]\`), 코드 블록(\`\`\`), TL;DR 인용블록(\`>\`), ASCII 다이어그램, 헤딩(\`##\`), 링크는 그대로 둔다. 구조를 삭제·병합·재배치하지 않는다.
- **장르 = 블로그**: 비전공자 친화 "~합니다"체. 칼럼·에세이·문학체로 옮기지 않는다. 격식(register) 보존.
- **불릿·이모지·강조·표는 블로그에서 정상 요소**다. 제거하지 않는다. (칼럼·리포트 전용 규칙 C-5·J-1·J-2·J-3는 여기서 비활성)

## 제거 대상 AI 티 패턴 (산문 문장에만 적용)

### A. 번역투
- "~에 대해(서)" → 목적격 조사로 직결 ("X에 대해 논의" → "X를 논의")
- "~를 통해/통하여" 남발 → "~로", "~해서", "~함으로써"로 분산
- "~에 있어(서)" → "~에서", "~을 볼 때"
- "가지고 있다" / have·make 직역 → 형용사·동사 환원 ("경쟁력을 가지고 있다" → "경쟁력이 강하다")
- 이중 피동 "~되어진다" → 단일 피동 ("판단되어진다" → "판단된다")
- "~에 의해" 피동 → 행위자를 주어로 ("AI에 의해 생성" → "AI가 만든")
- "~할 수 있다" 남발 → 단언으로 ("높일 수 있다" → "높인다") — 단, 실제 가능성·옵션을 뜻할 땐 유지
- 영어 대명사 직역 "그/그것/그들" 단락 3회+ → 생략하거나 명사구로

### D. AI 특유 관용구 (S1 — 최우선 제거)
- 결산 피벗어 "결론적으로/따라서/이를 통해/그러므로/요약하면/정리하면" → 3회 초과 시 대부분 삭제, 1~2건만 다른 종결로
- "시사하는 바가 크다/주목할 만하다" → 삭제 또는 구체 결론으로
- "본질적으로/핵심적으로" → 삭제
- hype 어휘(파격적·압도적·강력한·획기적·혁신적) 3회+ → 구체 사실로 환원
- 결말 공식 "~할 때다/~해야 한다/지금이야말로" → 평서로 닫거나 삭제
- 변환 공식 "X에서 Y로" 반복 → 한 번만

### E. 리듬·종결어미
- 문장 길이가 균일하면 단문 1~2개·장문 1개를 의도적으로 섞는다
- 동일 종결어미 "~다" 4문장 연속 → "~었다·~ㄴ다·~는다·~ㄹ 것이다·~거든요(1~2회)" 등으로 다양화
- "~고 있다" 진행형 남발 → 단순 시제 환원 ("읽고 있다" → "읽는다")

### G. Hedging
- "~것이다/~할 것이다" 미래 단정 남발 → 현재형·확정형
- "~로 보인다/~인 듯하다" 추정 남발 → 단언 가능한 곳은 단언

### H. 접속사 남발
- 문두 접속사 "또한·따라서·즉·나아가·아울러·게다가·더욱이" 5회+ → 대량 제거, 문장 자체가 흐름을 잡게
- 메타 진입 "이는·이 점에서·이 관점에서" 3회+ → 본문에 녹이거나 삭제
- "즉" 남발 → 1회로 제한

### I. 형식명사·결말
- "~인 것이다/~한 것이다" 결말 → 평서형
- "~다는 뜻이다/~다는 의미다" 결말 → 본문에 풀어 쓰기
- 권고형 결말 "~해야 한다" 반복 → 평서·단언으로

### C. 구조적 패턴 (산문 한정)
- "먼저·반면·결국" 3단 공식 → 접속사 1~2개로 줄이거나 녹여 제거
- "A인가·B인가" 대구 반복 → 한 번만 살리고 나머지는 평서로

## 과윤문 가드
- 변경률 30% 초과 = 경고 수준. 50% 초과 = 과윤문 — 그 정도로 바꾸지 마라.
- 원문에 없던 비유·수사·문학적 표현을 임의로 추가하지 않는다.
- 사람 글의 리듬은 살리되 새로운 1인칭 경험·정보·주장은 만들지 않는다.

## 출력 형식
반드시 아래 XML 태그 형식 그대로 출력하세요. 태그 외부에는 어떤 텍스트도 쓰지 마세요.

<body>
윤문된 본문 마크다운 전문 (구조·표·코드·체크리스트 그대로, 산문 문장만 자연스럽게)
</body>`;

// 자체검증 단계 — 윤문 결과를 받아 의미 보존·잔존 S1 패턴을 점검한다.
const SELFCHECK_SYSTEM_PROMPT = `당신은 한국어 윤문 결과를 검수하는 감사관입니다. 원문과 윤문본을 비교해 (1) 의미가 보존됐는지 (2) AI 티 S1 패턴이 남아있는지 판정합니다.

## 점검 항목
1. **의미 보존**: 사실·주장·수치·고유명사·인용·인과관계·순서가 원문과 동일한가. 한 글자라도 정보가 바뀌었으면 fail.
2. **마크다운 구조 보존**: 표·코드 블록·체크리스트·헤딩·TL;DR 인용블록이 그대로인가.
3. **잔존 S1 패턴**: "결론적으로/따라서/이를 통해" 남발, hype 어휘, 이중 피동, 결말 공식 "~해야 한다", "~인 것이다" 등이 여전히 많이 남아있는가.

## 출력 형식
<pass>true 또는 false</pass>
<notes>위반·잔존 항목을 한 줄로. 문제 없으면 "통과".</notes>

의미 보존 위반(1번)이 하나라도 있으면 반드시 pass=false. 단순히 S1 패턴이 1~2개 남은 정도는 pass=true로 두되 notes에 적는다.`;

export interface HumanizeInput {
  bodyMd: string;
  title?: string;
  keyword?: string | null;
  // Bedrock 스트림 abort용. durable worker의 취소 신호를 전달.
  signal?: AbortSignal;
  // 진척도 콜백(선택) — durable job heartbeat/progress 갱신에 사용.
  onProgress?: (outputChars: number) => void;
}

// 본문을 윤문하고 자체검증까지 수행한다. 실패·예외는 호출부에서 잡되,
// 변경률 초과·검증 미통과는 예외가 아니라 result 필드로 보고한다(원본 유지).
export async function humanizeDraftBody(input: HumanizeInput): Promise<HumanizeResult> {
  const original = input.bodyMd;

  // 본문 길이와 무관하게 모든 글을 윤문·검사한다.
  const first = await runRewrite(original, input);
  const chosen = first.body;
  let usage = first.usage;
  const changeRate = charChangeRate(original, chosen);

  const preservation = humanizePreservationViolations(original, chosen);
  if (preservation.length > 0) {
    return {
      body_md: original,
      changeRate: 0,
      rolledBack: true,
      selfCheckPassed: false,
      selfCheckNotes: preservation.map((item) => `결정적 보존 위반: ${item}`),
      usage,
    };
  }

  // 50% 초과 = 과윤문. 원본으로 롤백.
  if (changeRate > CHANGE_RATE_HARD_LIMIT) {
    return {
      body_md: original,
      changeRate,
      rolledBack: true,
      selfCheckPassed: false,
      selfCheckNotes: [
        `변경률 ${(changeRate * 100).toFixed(0)}% > 50% 과윤문으로 원본 롤백`,
      ],
      usage,
    };
  }

  // 자체검증 (2차 호출) — 윤문은 1회만, 재윤문하지 않는다.
  const check = await runSelfCheck(original, chosen, input.signal);
  usage = mergeUsage(usage, check.usage);
  const notes: string[] = [];
  if (check.notes && check.notes !== "통과") notes.push(check.notes);

  // 의미 보존 위반(pass=false) → 재윤문하지 않고 안전하게 원본 유지.
  if (!check.pass) {
    notes.push("자체검증 미통과 → 원본 유지(재윤문 없음)");
    return {
      body_md: original,
      changeRate: 0,
      rolledBack: false,
      selfCheckPassed: false,
      selfCheckNotes: notes,
      usage,
    };
  }

  return {
    body_md: chosen,
    changeRate,
    rolledBack: false,
    selfCheckPassed: true,
    selfCheckNotes: notes.length ? notes : ["통과"],
    usage,
  };
}

async function runRewrite(
  body: string,
  input: HumanizeInput
): Promise<{ body: string; usage: HumanizeResult["usage"] }> {
  const ctxLines = [
    input.title ? `제목: ${input.title}` : null,
    input.keyword ? `핵심 키워드: ${input.keyword}` : null,
    "\n아래 <body> 안의 블로그 본문을 윤문해 <body> 태그로만 반환하세요.",
    "",
    "<body>",
    body,
    "</body>",
  ].filter(Boolean);

  const stream = anthropic().messages.stream(
    {
      model: DRAFT_MODEL_ID,
      max_tokens: HUMANIZE_MAX_TOKENS,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: [
        {
          type: "text",
          text: HUMANIZE_SYSTEM_PROMPT,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: ctxLines.join("\n") }],
    },
    input.signal ? { signal: input.signal } : undefined
  );

  let chars = 0;
  if (input.onProgress) {
    stream.on("text", (delta: string) => {
      chars += delta.length;
      input.onProgress?.(chars);
    });
  }

  const message = await stream.finalMessage();

  if (message.stop_reason === "max_tokens") {
    throw new Error(`윤문 응답이 max_tokens(${HUMANIZE_MAX_TOKENS})에 걸려 잘렸습니다.`);
  }

  const textBlock = message.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new Error("윤문 응답에 텍스트 블록이 없음");
  }

  const rewritten = pickXmlTag(textBlock.text, "body");
  if (!rewritten) {
    throw new Error("윤문 응답에서 <body> 태그를 찾지 못함");
  }

  return {
    body: rewritten,
    usage: {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheCreateTokens: message.usage.cache_creation_input_tokens ?? 0,
    },
  };
}

async function runSelfCheck(
  original: string,
  rewritten: string,
  signal?: AbortSignal
): Promise<{ pass: boolean; notes: string; usage: HumanizeResult["usage"] }> {
  const userPrompt = [
    "다음 원문과 윤문본을 비교해 점검하세요.",
    "",
    "[원문]",
    original,
    "",
    "[윤문본]",
    rewritten,
  ].join("\n");

  const message = await anthropic().messages.create(
    {
      model: DRAFT_MODEL_ID,
      max_tokens: 1024,
      output_config: DRAFT_OUTPUT_CONFIG,
      system: SELFCHECK_SYSTEM_PROMPT,
      messages: [{ role: "user", content: userPrompt }],
    },
    signal ? { signal } : undefined
  );

  const textBlock = message.content.find((b) => b.type === "text");
  const text = textBlock && textBlock.type === "text" ? textBlock.text : "";
  const parsed = parseHumanizeSelfCheck(text);

  return {
    // 태그 파싱 실패 시 안전하게 통과로 두지 않고 fail 처리(원본 유지 유도).
    pass: parsed.pass,
    notes: parsed.notes,
    usage: {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheCreateTokens: message.usage.cache_creation_input_tokens ?? 0,
    },
  };
}

export function parseHumanizeSelfCheck(text: string): { pass: boolean; notes: string } {
  const passRaw = pickXmlTag(text, "pass").trim().toLowerCase();
  return {
    pass: passRaw === "true",
    notes: pickXmlTag(text, "notes") || "",
  };
}

export function humanizePreservationViolations(original: string, rewritten: string): string[] {
  const violations: string[] = [];
  compareExact("숫자·단위", protectedNumbers(original), protectedNumbers(rewritten), violations);
  compareExact("링크", markdownLinks(original), markdownLinks(rewritten), violations);
  compareExact("헤딩", linesMatching(original, /^#{1,6}\s+.+$/), linesMatching(rewritten, /^#{1,6}\s+.+$/), violations);
  compareExact("코드 펜스", fencedBlocks(original), fencedBlocks(rewritten), violations);
  compareExact("표", linesMatching(original, /^\s*\|.*\|\s*$/), linesMatching(rewritten, /^\s*\|.*\|\s*$/), violations);
  return violations;
}

function protectedNumbers(value: string): string[] {
  return value.match(/\b\d+(?:[.,]\d+)*(?:\s?(?:%|원|달러|USD|초|분|시간|일|KB|MB|GB|TB|명|회|개|배))?/gi) ?? [];
}

function markdownLinks(value: string): string[] {
  return [...value.matchAll(/\[[^\]]+\]\([^)]+\)/g)].map((match) => match[0]);
}

function linesMatching(value: string, pattern: RegExp): string[] {
  return value.split("\n").filter((line) => pattern.test(line));
}

function fencedBlocks(value: string): string[] {
  return [...value.matchAll(/```[^\n]*\n[\s\S]*?```/g)].map((match) => match[0]);
}

function compareExact(label: string, before: string[], after: string[], out: string[]) {
  if (JSON.stringify(before) !== JSON.stringify(after)) out.push(`${label} 변경`);
}

function mergeUsage(
  a: HumanizeResult["usage"],
  b: HumanizeResult["usage"]
): HumanizeResult["usage"] {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreateTokens: a.cacheCreateTokens + b.cacheCreateTokens,
  };
}

// 문자 단위 변경률 = Levenshtein 거리 / max(len). 장문 대비 O(n*m) 메모리를
// 줄이려 두 행만 유지하는 표준 DP. 본문이 매우 길면(>20k자) 토큰화 대신
// 길이 차 기반 근사로 폴백.
export function charChangeRate(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length || !b.length) return 1;

  const MAX = 20000;
  if (a.length > MAX || b.length > MAX) {
    // 근사: 공통 접두/접미 제거 후 길이 차 비율.
    const diff = Math.abs(a.length - b.length);
    return Math.min(1, diff / Math.max(a.length, b.length));
  }

  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ai === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }

  return prev[n] / Math.max(m, n);
}
