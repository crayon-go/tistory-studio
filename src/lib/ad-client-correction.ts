import { sanitizeImageAlt } from "./utils";
export const SOURCE_AD_CLIENT = "ca-pub-9527582522912841";
export const TARGET_AD_CLIENT = "ca-pub-7394067648690237";
export const AD_SLOT = "6259128452";

export type AdClientCorrectionReport = {
  ok: boolean;
  html: string;
  replacements: number;
  alreadyCorrect: number;
  error: string | null;
};

type Attribute = { value: string; start: number; end: number };
type Tag = {
  name: string;
  closing: boolean;
  start: number;
  end: number;
  attributes: Map<string, Attribute>;
  ancestors: string[];
};

const SPACE = /[\t\n\f\r ]/;
const VOID = new Set("area base br col embed hr img input link meta param source track wbr".split(" "));
const RAW = new Set("script style textarea title xmp iframe noembed noframes noscript".split(" "));
const INERT = new Set("template pre code samp kbd svg math select option".split(" "));

function fail(message: string, offset: number): never {
  throw new SyntaxError(`${message} at offset ${offset}`);
}

function hasClass(tag: Tag, name: string): boolean {
  return tag.attributes.get("class")?.value.split(/[\t\n\f\r ]+/).includes(name) ?? false;
}

// This is deliberately a strict subset of HTML, not a browser's error-repair parser.
// All offsets refer to the original string; nothing is decoded or reserialized.
function scan(html: string, bodyOnly = false, publicDocument = false): Tag[] {
  const tags: Tag[] = [];
  const stack: string[] = [];
  let offset = 0;
  if (html.includes("\0")) fail("NUL in HTML", html.indexOf("\0"));

  while (offset < html.length) {
    const start = html.indexOf("<", offset);
    if (start === -1) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1 || /<!--|--!>|^>|^->/.test(html.slice(start + 4, end))) {
        fail("Ambiguous or unclosed comment", start);
      }
      offset = end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", start) && stack.some((name) => name === "svg" || name === "math")) {
      const end = html.indexOf("]]>", start + 9);
      if (end === -1) fail("Unclosed CDATA", start);
      offset = end + 3;
      continue;
    }
    const doctype = /^<!doctype\s+html\s*>/i.exec(html.slice(start));
    if (doctype) {
      if (bodyOnly || (!publicDocument && (stack.length || tags.length))) fail("Unexpected document declaration", start);
      offset = start + doctype[0].length;
      continue;
    }
    const opening = /^<(\/)?([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/i.exec(html.slice(start));
    if (!opening) {
      if (/^<[!/?a-z]/i.test(html.slice(start))) fail("Malformed markup", start);
      offset = start + 1; // A literal comparison such as "1 < 2" is text.
      continue;
    }
    const closing = Boolean(opening[1]);
    const name = opening[2].toLowerCase();
    if (name === "plaintext") fail("Unsupported plaintext element", start);
    if (bodyOnly && ["html", "head", "body"].includes(name)) fail("Expected editor body fragment", start);
    const attributes = new Map<string, Attribute>();
    let cursor = start + opening[0].length;
    let selfClosing = false;
    while (true) {
      const beforeSpace = cursor;
      while (cursor < html.length && SPACE.test(html[cursor])) cursor++;
      if (html[cursor] === ">") { cursor++; break; }
      if (html.startsWith("/>", cursor) && !closing) { selfClosing = true; cursor += 2; break; }
      if (closing || cursor >= html.length || cursor === beforeSpace) fail("Malformed tag", cursor);
      const attr = /^[^\t\n\f\r /<>="'`\0]+/.exec(html.slice(cursor));
      if (!attr) fail("Malformed attribute", cursor);
      const key = attr[0].toLowerCase();
      if (attributes.has(key) && (!publicDocument || key === "class")) fail(`Duplicate attribute ${key}`, cursor);
      cursor += attr[0].length;
      const afterName = cursor;
      while (cursor < html.length && SPACE.test(html[cursor])) cursor++;
      let valueStart = cursor;
      let valueEnd = cursor;
      if (html[cursor] === "=") {
        cursor++;
        while (cursor < html.length && SPACE.test(html[cursor])) cursor++;
        const quote = html[cursor];
        if (quote === '"' || quote === "'") {
          valueStart = ++cursor;
          valueEnd = html.indexOf(quote, cursor);
          if (valueEnd === -1) fail("Unclosed attribute value", cursor);
          cursor = valueEnd + 1;
        } else {
          valueStart = cursor;
          while (cursor < html.length && !SPACE.test(html[cursor]) && html[cursor] !== ">") cursor++;
          valueEnd = cursor;
          if (valueStart === valueEnd || /["'`<=]/.test(html.slice(valueStart, valueEnd))) {
            fail("Malformed unquoted attribute", valueStart);
          }
        }
      } else {
        cursor = afterName;
      }
      if (!attributes.has(key)) {
        attributes.set(key, { value: html.slice(valueStart, valueEnd), start: valueStart, end: valueEnd });
      }
    }
    const ancestors = [...stack];
    const foreign = stack.some((parent) => parent === "svg" || parent === "math") || name === "svg" || name === "math";
    if (publicDocument) {
      // Skin markup need not be globally balanced. Track only contexts that hide
      // candidate containers; the extractor balances divs and validates the body.
      if (closing) {
        const parent = stack.lastIndexOf(name);
        if (parent !== -1) stack.length = parent;
      } else if (selfClosing && !VOID.has(name) && !foreign) {
        fail(`Ambiguous self-closing ${name}`, start);
      } else if (!selfClosing && (INERT.has(name) || RAW.has(name))) {
        stack.push(name);
      }
    } else if (closing) {
      if (stack.pop() !== name) fail(`Unbalanced closing ${name}`, start);
    } else if (selfClosing && !VOID.has(name) && !foreign) {
      fail(`Ambiguous self-closing ${name}`, start);
    } else if (!VOID.has(name) && !selfClosing) {
      stack.push(name);
    }
    tags.push({ name, closing, start, end: cursor, attributes, ancestors });
    offset = cursor;
    if (!closing && !selfClosing && RAW.has(name)) {
      const endTag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "ig");
      endTag.lastIndex = cursor;
      const end = endTag.exec(html);
      if (!end) fail(`Unclosed ${name}`, start);
      // Script double-escaped states have different end-tag rules. Refuse them.
      if (name === "script" && /<!--[\s\S]*<script(?=[\t\n\f\r />])/i.test(html.slice(cursor, end.index))) {
        fail("Ambiguous escaped script", start);
      }
      offset = end.index;
    }
  }
  if (!publicDocument && stack.length) fail(`Unclosed ${stack[stack.length - 1]}`, html.length);
  return tags;
}

/** Correct only editor BODY HTML, never a public document. Invalid input is unchanged. */
export function correctAdClient(html: string): AdClientCorrectionReport {
  try {
    const changes: Attribute[] = [];
    let alreadyCorrect = 0;
    for (const tag of scan(html, true)) {
      if (tag.closing || tag.name !== "ins" || tag.ancestors.some((name) => INERT.has(name))) continue;
      if (!hasClass(tag, "adsbygoogle") || tag.attributes.get("data-ad-slot")?.value !== AD_SLOT) continue;
      // Hosted/platform inventory is not editor-owned inventory, even with matching IDs.
      if (tag.attributes.has("data-ad-host") || tag.attributes.has("data-ad-host-channel")) continue;
      const client = tag.attributes.get("data-ad-client");
      if (client?.value === SOURCE_AD_CLIENT) changes.push(client);
      else if (client?.value === TARGET_AD_CLIENT) alreadyCorrect++;
    }
    let corrected = "";
    let offset = 0;
    for (const change of changes) {
      corrected += html.slice(offset, change.start) + TARGET_AD_CLIENT;
      offset = change.end;
    }
    corrected += html.slice(offset);
    return { ok: true, html: corrected, replacements: changes.length, alreadyCorrect, error: null };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { ok: false, html, replacements: 0, alreadyCorrect: 0, error: error.message };
  }
}

/**
 * Editor-source repair for image placeholders whose JSON alt holds quotes or angle brackets.
 * Tistory renders that alt unescaped, which breaks the public img tag. Only the alt value changes.
 */
export function repairImageAltQuotes(source: string): { html: string; repaired: number } {
  let repaired = 0;
  const html = source.replace(/(\[##_Image\|[^\]]*?\|)(\{[^\]]*?\})(_##\])/g, (whole, head: string, json: string, tail: string) => {
    let alt: unknown;
    try { alt = (JSON.parse(json) as { alt?: unknown }).alt; } catch { return whole; }
    if (typeof alt !== "string" || sanitizeImageAlt(alt) === alt) return whole;
    const from = `"alt":${JSON.stringify(alt)}`;
    if (json.split(from).length !== 2) throw new SyntaxError("Ambiguous image alt in placeholder");
    repaired++;
    return head + json.replace(from, `"alt":${JSON.stringify(sanitizeImageAlt(alt))}`) + tail;
  });
  return { html, repaired };
}

/** Public-side counterpart: the alt Tistory renders from a repaired placeholder, applied to the broken render. */
export function repairRenderedAltQuotes(document: string): string {
  return document.replace(/(<img\b[^<>]*?\salt=")((?:(?!" loading=")[^<>])*)(" loading=")/g,
    (whole, head: string, alt: string, tail: string) => alt.includes('"') ? head + sanitizeImageAlt(alt) + tail : whole);
}

/** Exact delta verification: no whitespace, markup, or unrelated ID normalization. */
export function verifyAdClientCorrection(before: string, after: string): boolean {
  const expected = correctAdClient(before);
  return expected.ok && expected.html === after;
}

/** Return the exact inner HTML of one balanced div.contents_style, or throw SyntaxError. */
export function extractPublishedBody(document: string): string {
  let container: Tag | undefined;
  let end: number | undefined;
  let depth = 0;
  for (const tag of scan(document, false, true)) {
    if (tag.name !== "div" || tag.ancestors.some((name) => INERT.has(name))) continue;
    if (!tag.closing && hasClass(tag, "contents_style")) {
      if (container) fail("Multiple div.contents_style containers", tag.start);
      container = tag;
      depth = 1;
    } else if (container && end === undefined) {
      depth += tag.closing ? -1 : 1;
      if (depth === 0) end = tag.start;
    }
  }
  if (!container) throw new SyntaxError("Expected one div.contents_style; found 0");
  if (end === undefined) fail("Unclosed contents_style container", container.start);
  const body = document.slice(container.end, end);
  scan(body, true);
  return body;
}
