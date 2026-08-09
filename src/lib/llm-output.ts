export function pickXmlTag(text: string, tag: string): string {
  const source = stripXmlFence(text);
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = source.match(
    new RegExp(`<${escapedTag}(?:\\s+[^>]*)?>([\\s\\S]*?)</${escapedTag}>`, "i")
  );
  return m ? m[1].trim() : "";
}

function stripXmlFence(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:xml)?\s*\n([\s\S]*?)\n```$/i);
  return fenced ? fenced[1].trim() : text;
}
