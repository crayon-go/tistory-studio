export interface StructureNormalizationResult {
  bodyMd: string;
  changed: boolean;
  beforeH2: number;
  afterH2: number;
  demoted: number;
  removedLeadingSummary: boolean;
}

const MAX_H2 = 6;
const METHOD_HEADING_RE =
  /^##\s+(방법\s*\d+|해결법\s*\d+|\d+[.)]\s+|\d+단계|Step\s*\d+|체크\s*\d+)/i;

export function normalizeDraftStructure(bodyMd: string): StructureNormalizationResult {
  const summaryRemoved = stripLeadingSummaryBlock(bodyMd);
  bodyMd = summaryRemoved.bodyMd;
  const beforeH2 = countH2(bodyMd);
  if (beforeH2 <= MAX_H2) {
    return {
      bodyMd,
      changed: summaryRemoved.changed,
      beforeH2,
      afterH2: beforeH2,
      demoted: 0,
      removedLeadingSummary: summaryRemoved.changed,
    };
  }

  const lines = bodyMd.split("\n");
  let demoted = 0;

  for (let i = 0; i < lines.length; i++) {
    if (METHOD_HEADING_RE.test(lines[i])) {
      lines[i] = lines[i].replace(/^##\s+/, "### ");
      demoted++;
    }
  }

  let currentH2 = countH2(lines.join("\n"));
  if (currentH2 > MAX_H2) {
    // 마지막 H2는 마무리 섹션이므로 강등 대상에서 제외.
    // (제목은 글마다 다를 수 있어 "## 마무리" 이름 매칭 대신 위치로 판단)
    const lastH2Index = lines.reduce((acc, line, i) => (/^##\s+/.test(line) ? i : acc), -1);
    for (let i = lines.length - 1; i >= 0 && currentH2 > MAX_H2; i--) {
      if (!/^##\s+/.test(lines[i])) continue;
      if (i === lastH2Index) continue;
      if (isFirstH2(lines, i)) continue;
      lines[i] = lines[i].replace(/^##\s+/, "### ");
      currentH2--;
      demoted++;
    }
  }

  const bodyMdNext = lines.join("\n");
  const afterH2 = countH2(bodyMdNext);
  return {
    bodyMd: bodyMdNext,
    changed: bodyMdNext !== bodyMd,
    beforeH2,
    afterH2,
    demoted,
    removedLeadingSummary: summaryRemoved.changed,
  };
}

function stripLeadingSummaryBlock(markdown: string): { bodyMd: string; changed: boolean } {
  const lines = markdown.split("\n");
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === "") idx++;
  if (!lines[idx]?.startsWith(">")) return { bodyMd: markdown, changed: false };
  let end = idx;
  while (end < lines.length && (lines[end].startsWith(">") || lines[end].trim() === "")) {
    if (lines[end].trim() === "" && !lines[end + 1]?.startsWith(">")) break;
    end++;
  }
  const next = [...lines.slice(0, idx), ...lines.slice(end + 1)];
  return { bodyMd: next.join("\n").replace(/^\n+/, ""), changed: true };
}

function countH2(markdown: string): number {
  return (markdown.match(/^##\s+/gm) ?? []).length;
}

function isFirstH2(lines: string[], index: number): boolean {
  for (let i = 0; i < index; i++) {
    if (/^##\s+/.test(lines[i])) return false;
  }
  return true;
}
