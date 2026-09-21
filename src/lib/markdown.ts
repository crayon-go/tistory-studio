// 매우 단순한 마크다운 → HTML 변환기. 티스토리 에디터에 붙여넣을 용도.
// 외부 의존성 없이 의도한 변환만 수행.
// 티스토리 스킨 CSS에 의존하지 않도록 inline style을 직접 박는다.

import { escapeHtml } from "./utils";

const PRE_STYLE =
  "background:#1e1e1e;color:#f4f4f5;padding:16px 18px;border-radius:8px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.6;margin:16px 0;";
const PRE_CODE_STYLE = "color:inherit;background:transparent;padding:0;font-size:inherit;";

// ASCII 다이어그램 등 텍스트 도식용 — 코드처럼 안 보이게 밝은 카드 톤 + 모노스페이스 유지(정렬 보존).
const DIAGRAM_STYLE =
  "background:#f8fafc;color:#334155;padding:20px 22px;border:1px solid #e2e8f0;border-radius:12px;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13.5px;line-height:1.7;margin:18px 0;white-space:pre;";

// 체크리스트(- [ ] / - [x]) — 진짜 체크박스 리스트로 렌더.
const CHECKLIST_UL_STYLE = "list-style:none;padding:0;margin:18px 0;";
const CHECKLIST_LI_STYLE =
  "display:flex;align-items:flex-start;gap:10px;padding:9px 14px;margin:6px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;color:#1e293b;line-height:1.6;";
const CHECKBOX_ON = "color:#10b981;font-weight:700;flex-shrink:0;";
const CHECKBOX_OFF = "color:#94a3b8;font-weight:700;flex-shrink:0;";
const INLINE_CODE_STYLE =
  "background:#f4f4f5;color:#be185d;padding:2px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;";

// 인용 블록 — 부드러운 회색 배경 + 좌측 강조 띠
const BLOCKQUOTE_STYLE =
  "border-left:4px solid #6366f1;background:#f8fafc;padding:14px 18px;margin:18px 0;border-radius:0 6px 6px 0;color:#334155;line-height:1.7;";

// 표 — 헤더 강조 + 줄무늬
const TABLE_STYLE =
  "border-collapse:collapse;width:100%;margin:0;font-size:14px;line-height:1.5;";
const THEAD_STYLE = "background:#f1f5f9;";
const TH_STYLE =
  "border:1px solid #e2e8f0;padding:10px 12px;text-align:left;font-weight:600;color:#0f172a;";
const TD_STYLE = "border:1px solid #e2e8f0;padding:10px 12px;color:#1e293b;vertical-align:top;";
const TR_EVEN_STYLE = "background:#fafbfc;";

// Retain the exported name, but never infer redundancy from blockquote syntax.
export function stripLeadingSummary(md: string): string {
  return md;
}

// 헤딩 앵커 id용 슬러그 — 한글 보존, 공백은 대시, 특수문자 제거.
// 같은 글 안의 중복 헤딩은 -2, -3 접미사로 구분.
export function headingSlug(text: string, used: Set<string>): string {
  const base =
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/[^a-z0-9가-힣\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60) || "section";
  let slug = base;
  let n = 2;
  while (used.has(slug)) slug = `${base}-${n++}`;
  used.add(slug);
  return slug;
}

// 표 모바일 대응 — 래퍼가 가로 스크롤을 받아 5열+ 표가 좁은 화면에서 뭉개지지 않게 한다.
const TABLE_WRAP_STYLE = "overflow-x:auto;-webkit-overflow-scrolling:touch;margin:18px 0;";

export function mdToHtml(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  // 발행 페이지의 h1=블로그명, h2=글 제목이므로 본문 섹션은 h3부터가 올바른 계층.
  // 마크다운 ##(h2)→h3, ###(h3)→h4 로 한 단계 강등한다.
  const usedSlugs = new Set<string>();
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  // 중첩 리스트 스택 — 하위 리스트가 부모 li 안에서 닫히도록 항목의 열린 상태도 추적한다.
  const listStack: {
    type: "ul" | "ol";
    indent: number;
    itemOpen: boolean;
    itemHasChild: boolean;
  }[] = [];
  let paraBuf: string[] = [];
  let quoteBuf: string[] = [];

  function flushPara() {
    if (paraBuf.length === 0) return;
    const text = inlineFormat(paraBuf.join(" ").trim());
    if (text) out.push(`<p>${text}</p>`);
    paraBuf = [];
  }

  function flushQuote() {
    if (quoteBuf.length === 0) return;
    // 연속된 `>` 줄은 하나의 blockquote로 합친다 (줄 사이는 <br>).
    // 티스토리 에디터가 blockquote 안에 자동으로 <p>를 추가하므로 텍스트만 넣는다.
    const text = quoteBuf.map((l) => inlineFormat(l)).join("<br>");
    out.push(`<blockquote style="${BLOCKQUOTE_STYLE}">${text}</blockquote>`);
    quoteBuf = [];
  }

  function closeCurrentItem(current: (typeof listStack)[number]) {
    if (!current.itemOpen) return;
    if (current.itemHasChild) out.push("</li>");
    else out[out.length - 1] += "</li>";
    current.itemOpen = false;
    current.itemHasChild = false;
  }

  function closeCurrentList() {
    const current = listStack.pop();
    if (!current) return;
    closeCurrentItem(current);
    out.push(`</${current.type}>`);
  }

  function closeAllLists() {
    while (listStack.length > 0) closeCurrentList();
  }

  function openListItem(type: "ul" | "ol", indent: number, content: string, start = 1) {
    flushPara();
    flushQuote();
    while (
      listStack.length > 0 &&
      listStack[listStack.length - 1].indent > indent
    ) {
      closeCurrentList();
    }

    let top = listStack[listStack.length - 1];
    if (!top || indent > top.indent) {
      if (top?.itemOpen) top.itemHasChild = true;
      out.push(type === "ol" && start !== 1 ? `<ol start="${start}">` : `<${type}>`);
      top = { type, indent, itemOpen: false, itemHasChild: false };
      listStack.push(top);
    } else {
      closeCurrentItem(top);
      if (top.type !== type) {
        out.push(`</${top.type}>`);
        listStack.pop();
        out.push(type === "ol" && start !== 1 ? `<ol start="${start}">` : `<${type}>`);
        top = { type, indent, itemOpen: false, itemHasChild: false };
        listStack.push(top);
      }
    }
    out.push(`<li>${inlineFormat(content)}`);
    top.itemOpen = true;
    top.itemHasChild = false;
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    if (line.trimStart().startsWith("```") && line.trim().startsWith("```")) {
      flushPara();
      flushQuote();
      closeAllLists();
      if (inCode) {
        out.push(renderFencedBlock(codeBuf, codeLang));
        codeBuf = [];
        codeLang = "";
        inCode = false;
      } else {
        codeLang = line.trim().slice(3).trim();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    if (!line.trim()) {
      flushPara();
      flushQuote();
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      // Blank lines separate loose list items, not the list itself.
      if (!/^\s*(?:[-*]|\d+\.)\s+/.test(lines[next] ?? "")) closeAllLists();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushPara();
      flushQuote();
      closeAllLists();
      // 계층 강등(h2→h3) + 앵커 id — 글 제목(h2)이 유일한 상위 헤딩이 되도록.
      const level = Math.min(heading[1].length + 1, 6);
      const text = inlineFormat(heading[2]);
      const id = headingSlug(heading[2], usedSlugs);
      out.push(`<h${level} id="${id}">${text}</h${level}>`);
      continue;
    }

    // 체크리스트(- [ ] / - [x]) — 연속 라인을 모아 체크박스 리스트로 렌더
    const checkbox = line.match(/^\s*[-*]\s+\[([ xX])\]\s*(.*)$/);
    if (checkbox) {
      flushPara();
      flushQuote();
      closeAllLists();
      const items: string[] = [];
      let j = i;
      while (j < lines.length) {
        const m = lines[j].match(/^\s*[-*]\s+\[([ xX])\]\s*(.*)$/);
        if (!m) break;
        const box = m[1].toLowerCase() === "x"
          ? `<span style="${CHECKBOX_ON}">☑</span>`
          : `<span style="${CHECKBOX_OFF}">☐</span>`;
        items.push(`<li style="${CHECKLIST_LI_STYLE}">${box}<span>${inlineFormat(m[2])}</span></li>`);
        j++;
      }
      out.push(`<ul style="${CHECKLIST_UL_STYLE}">${items.join("")}</ul>`);
      i = j - 1;
      continue;
    }

    // 리스트 — 선행 공백을 들여쓰기 깊이로 해석 (2칸 = 1단계)
    const listMatch = line.match(/^(\s*)([-*]|\d+\.)\s+(.+)$/);
    if (listMatch) {
      const indent = Math.floor(listMatch[1].length / 2);
      const type: "ul" | "ol" = /^\d+\.$/.test(listMatch[2]) ? "ol" : "ul";
      openListItem(type, indent, listMatch[3], type === "ol" ? Number.parseInt(listMatch[2], 10) : 1);
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      flushPara();
      closeAllLists();
      quoteBuf.push(line.replace(/^\s*>\s?/, ""));
      continue;
    }

    if (line.startsWith("|") && lines[i + 1]?.match(/^\|[\s\-|:]+\|$/)) {
      flushPara();
      flushQuote();
      closeAllLists();
      const headerCells = splitTableRow(line);
      i += 2;
      // 모바일 가로 스크롤 래퍼 — 표 자체 margin은 래퍼로 이동
      out.push(`<div style="${TABLE_WRAP_STYLE}">`);
      out.push(`<table style="${TABLE_STYLE}"><thead style="${THEAD_STYLE}"><tr>`);
      for (const c of headerCells) out.push(`<th style="${TH_STYLE}">${inlineFormat(c)}</th>`);
      out.push("</tr></thead><tbody>");
      let rowIdx = 0;
      while (i < lines.length && lines[i].startsWith("|")) {
        const row = splitTableRow(lines[i]);
        const trStyle = rowIdx % 2 === 1 ? ` style="${TR_EVEN_STYLE}"` : "";
        out.push(`<tr${trStyle}>`);
        for (const c of row) out.push(`<td style="${TD_STYLE}">${inlineFormat(c)}</td>`);
        out.push("</tr>");
        i++;
        rowIdx++;
      }
      i--;
      out.push("</tbody></table></div>");
      continue;
    }

    closeAllLists();
    paraBuf.push(line);
  }

  flushPara();
  flushQuote();
  closeAllLists();
  if (inCode && codeBuf.length > 0) {
    out.push(renderFencedBlock(codeBuf, codeLang));
  }

  return out.join("\n");
}

// 펜스 코드블록 렌더링 분기:
//  - 언어 태그 없고 모든 줄이 체크리스트(- [ ]/[x]) → 체크박스 리스트
//  - 언어 태그 없고 그 외 (ASCII 다이어그램 등) → 밝은 카드 톤 모노스페이스 박스
//  - 언어 태그 있음 (js, bash 등) → 다크 코드블록
function renderFencedBlock(buf: string[], lang: string): string {
  const content = buf.join("\n");

  if (!lang) {
    const nonEmpty = buf.filter((l) => l.trim() !== "");
    const checkRe = /^\s*-\s*\[([ xX])\]\s*(.*)$/;
    const isChecklist = nonEmpty.length > 0 && nonEmpty.every((l) => checkRe.test(l));
    if (isChecklist) {
      const items = nonEmpty
        .map((l) => {
          const m = l.match(checkRe)!;
          const checked = m[1].toLowerCase() === "x";
          const box = checked
            ? `<span style="${CHECKBOX_ON}">☑</span>`
            : `<span style="${CHECKBOX_OFF}">☐</span>`;
          return `<li style="${CHECKLIST_LI_STYLE}">${box}<span>${inlineFormat(m[2])}</span></li>`;
        })
        .join("");
      return `<ul style="${CHECKLIST_UL_STYLE}">${items}</ul>`;
    }
    // ASCII 다이어그램 등 — 밝은 카드 박스 (모노스페이스로 정렬 보존, 코드 느낌 완화)
    return `<pre style="${DIAGRAM_STYLE}">${escapeHtml(content)}</pre>`;
  }

  // 실제 코드 — 다크 코드블록
  const langAttr = ` class="language-${lang}"`;
  return `<pre style="${PRE_STYLE}"><code${langAttr} style="${PRE_CODE_STYLE}">${escapeHtml(content)}</code></pre>`;
}

function splitTableRow(line: string): string[] {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function inlineFormat(s: string): string {
  let prefix = "MARKDOWNINLINE";
  while (s.includes(prefix)) prefix += "X";
  const tokens: string[] = [];
  const protect = (html: string) => `${prefix}${tokens.push(html) - 1}END`;
  // Protect literal code, escaped punctuation and link attributes from later formatting.
  let r = s.replace(/(?<!\\)`([^`]+)`/g, (_match, code: string) => protect(`<code style="${INLINE_CODE_STYLE}">${escapeHtml(code)}</code>`));
  r = r.replace(/\\([\\`*{}\[\]()#+\-.!_|<>])/g, (_match, character: string) => protect(escapeHtml(character)));
  r = escapeHtml(r);
  r = r.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label: string, href: string) =>
    !href.includes(prefix) && isSafeLinkHref(href) ? `${protect(`<a href="${href}">`)}${label}${protect("</a>")}` : label
  );
  r = r.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  r = r.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>");
  for (let index = tokens.length - 1; index >= 0; index--) {
    r = r.replaceAll(`${prefix}${index}END`, () => tokens[index]);
  }
  return r;
}

function isSafeLinkHref(href: string): boolean {
  const normalized = href.trim();
  if (/\s|[\u0000-\u001f\u007f]/.test(normalized)) return false;
  return /^(?:https?:\/\/|#|\/(?!\/)|\.\.?\/)/i.test(normalized);
}
