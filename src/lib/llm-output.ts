export function pickXmlTag(text: string, tag: string): string {
  const source = stripXmlFence(text);
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`</?${escapedTag}(?=[\\s/>]|$)`, "gi");
  const fullTag = new RegExp(`^<(/?)${escapedTag}(?:\\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>`, "i");
  let fences = codeFences(source, escapedTag);
  let start: number | undefined;
  let end: number | undefined;
  let consumed = 0;
  for (const token of source.matchAll(pattern)) {
    const index = token.index;
    if (index < consumed) continue;
    if (fences.some((fence) => index >= fence.start && index < fence.end)) continue;
    const match = source.slice(index).match(fullTag);
    if (!match) return "";
    consumed = index + match[0].length;
    if (match[1]) {
      if (start === undefined || end !== undefined || !new RegExp(`^</${escapedTag}\\s*>$`, "i").test(match[0])) return "";
      end = index;
    } else {
      // Multiple or nested wrappers are ambiguous; never return a partial candidate.
      if (start !== undefined || /\/\s*>$/.test(match[0])) return "";
      start = index + match[0].length;
      const offset = start;
      // Markdown may start immediately after <body>, without a framing newline.
      fences = [...fences.filter((fence) => fence.end <= offset), ...codeFences(source.slice(offset), escapedTag).map((fence) => ({
        ...fence, start: fence.start + offset, end: fence.end + offset,
      }))];
    }
  }
  if (start === undefined || end === undefined) return "";
  const value = source.slice(start, end);
  const protectedFences = codeFences(value);
  const trimStart = value.length - value.trimStart().length;
  const trimEnd = value.trimEnd().length;
  return value.slice(
    Math.min(trimStart, protectedFences[0]?.start ?? trimStart),
    Math.max(trimEnd, protectedFences.at(-1)?.end ?? trimEnd)
  );
}

function stripXmlFence(text: string): string {
  const trimmed = text.trim();
  const opening = trimmed.match(/^(?:`{3,}|~{3,})(?:xml)?[ \t]*\r?\n/i);
  if (!opening) return text;
  const fence = codeFences(trimmed)[0];
  if (!fence?.closed || fence.end !== trimmed.length) return text;
  return trimmed.slice(opening[0].length, trimmed.lastIndexOf("\n")).replace(/\r$/, "");
}

export function collectModelText(message: {
  stop_reason?: string | null;
  content: readonly { type: string; text?: string }[];
}): string {
  if (message.stop_reason === "max_tokens") throw new Error("model response reached max_tokens limit");
  const parts = message.content.filter((block) => block.type === "text").map((block) => {
    if (typeof block.text !== "string") throw new Error("invalid model text block");
    return block.text;
  });
  // Blocks can split a tag, JSON token, or code line. Do not invent separators.
  const text = parts.join("");
  if (!text.trim()) throw new Error("model response missing text");
  return text;
}

export function fencedCodeBlocks(text: string): string[] {
  return codeFences(text).filter((fence) => fence.closed).map((fence) => text.slice(fence.start, fence.end));
}

function codeFences(text: string, escapedClosingTag?: string): { start: number; end: number; closed: boolean }[] {
  const ranges: { start: number; end: number; closed: boolean }[] = [];
  // A wrapper close may directly follow the final Markdown fence without a newline.
  const closingPattern = new RegExp(`^ {0,3}(\`{3,}|~{3,})[ \\t]*(?=$${escapedClosingTag ? `|</${escapedClosingTag}\\s*>` : ""})`, "i");
  let open: { start: number; marker: string } | undefined;
  for (const match of text.matchAll(/[^\n]+(?:\n|$)|\n/g)) {
    const line = match[0].replace(/\r?\n$/, "");
    if (open) {
      const closing = line.match(closingPattern);
      if (closing && closing[1][0] === open.marker[0] && closing[1].length >= open.marker.length) {
        if (closing[0].length < line.length && escapedClosingTag) {
          // Prefer a real Markdown close: an earlier "~~~</body>" can be example text.
          const remainder = text.slice(match.index + match[0].length);
          const standalone = new RegExp(`^ {0,3}${open.marker[0]}{${open.marker.length},}[ \\t]*\\r?$`, "m");
          if (standalone.test(remainder)) continue;
          const adjacent = new RegExp(`^ {0,3}${open.marker[0]}{${open.marker.length},}[ \\t]*</${escapedClosingTag}\\s*>`, "im");
          // Leave the fence unresolved rather than selecting an ambiguous earlier prefix.
          if (adjacent.test(remainder)) break;
        }
        ranges.push({ start: open.start, end: match.index + closing[0].length, closed: true });
        open = undefined;
      }
    } else {
      const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (opening && !(opening[1][0] === "`" && opening[2].includes("`"))) {
        open = { start: match.index, marker: opening[1] };
      }
    }
  }
  if (open) ranges.push({ start: open.start, end: text.length, closed: false });
  return ranges;
}
