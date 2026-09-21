import type { SlotState, ThumbnailCandidate } from "./thumbnails-types";
import { escapeHtml } from "./utils";

export type BodyImageSlot = "body1" | "body2" | "outro";
export const BODY_IMAGE_SLOTS: readonly BodyImageSlot[] = ["body1", "body2", "outro"];

export function isRelatedPostsHeading(title: string): boolean {
  const normalized = title.trim().replace(/^[*_]+|[*_.!?:]+$/g, "").trim();
  return /^(?:함께\s*보면\s*좋은\s*글|관련\s*(?:글|포스트)|related\s+posts)$/i.test(normalized);
}

// Fenced examples are content, never section boundaries. Keep H3s inside their H2.
export function extractArticleSections(markdown: string): { title: string; body: string }[] {
  const sections: { title: string; body: string }[] = [];
  let current: { title: string; lines: string[]; hasContent: boolean } | null = null;
  let fence: { character: string; length: number } | null = null;
  const finish = () => {
    if (current?.hasContent) {
      sections.push({ title: current.title, body: current.lines.join("\n").trim() });
    }
    current = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    const delimiter = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      current?.lines.push(line);
      if (delimiter && delimiter[1][0] === fence.character && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      else if (current && line.trim()) current.hasContent = true;
      continue;
    }
    if (delimiter) {
      fence = { character: delimiter[1][0], length: delimiter[1].length };
      current?.lines.push(line);
      continue;
    }
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/);
    if (heading) {
      finish();
      if (isRelatedPostsHeading(heading[1])) break;
      current = { title: heading[1], lines: [], hasContent: false };
    } else {
      current?.lines.push(line);
      if (current && line.trim() && !/^#{1,6}\s+/.test(line)) current.hasContent = true;
    }
  }
  finish();
  return sections;
}

export function getBodyImageSectionIndexes(count: number): Record<BodyImageSlot, number | null> {
  return count < 3
    ? { body1: null, body2: null, outro: null }
    : { body1: 0, body2: Math.floor((count - 1) / 2), outro: count - 1 };
}

// Resolve persisted unkeyed queues BEFORE filtering failed files/uploads.
export function withBodyImageSlots<T extends { slot?: BodyImageSlot; path?: string }>(images: readonly T[]): (Omit<T, "slot"> & { slot: BodyImageSlot })[] {
  return images.flatMap((image, index) => {
    const basename = image.path?.split(/[\\/]/).pop();
    const pathSlot = BODY_IMAGE_SLOTS.find((slot) => basename === `${slot}.jpg`);
    const slot = image.slot ?? pathSlot ?? BODY_IMAGE_SLOTS[index];
    return BODY_IMAGE_SLOTS.includes(slot) ? [{ ...image, slot }] : [];
  });
}

export function getReadyBodyImageSlots(slots: readonly SlotState[]): (SlotState & { key: BodyImageSlot; candidate: ThumbnailCandidate })[] {
  return BODY_IMAGE_SLOTS.flatMap((key) => {
    const slot = slots.find((item) => item.key === key);
    return slot?.status === "done" && slot.candidate?.altText?.trim()
      ? [{ ...slot, key, candidate: slot.candidate }] : [];
  });
}

// Includes unmarked ads in persisted publish snapshots.
const ARTICLE_AD_BLOCK = /<!--article-ad-->(?:(?!<!--\/article-ad-->)[\s\S])*<!--\/article-ad-->|<ins class="adsbygoogle"[^>]*>\s*<\/ins>\s*<script>[^<]*<\/script>/;

function beforeTrailingAd(html: string, end: number): number {
  const prefix = html.slice(0, end);
  const ad = prefix.match(new RegExp(`(?:${ARTICLE_AD_BLOCK.source})\\s*$`));
  return ad ? ad.index! : end;
}

// Only consumes our rendered article HTML, not arbitrary DOM/skin headings.
export function getArticleHtmlSections(html: string): { id: string; text: string; index: number; end: number }[] {
  const level = /<h3\b/i.test(html) ? 3 : 2; // Persisted legacy snapshots used h2.
  const headings = [...html.matchAll(new RegExp(`<h${level}\\b([^>]*)>([\\s\\S]*?)<\\/h${level}>`, "gi"))];
  const sections = [];
  for (const [index, heading] of headings.entries()) {
    if (level === 2 && /\bid=/.test(heading[1])) continue; // Markdown # is an article title, not a section.
    const text = heading[2].replace(/<[^>]+>/g, "").trim();
    if (isRelatedPostsHeading(text)) break;
    const end = beforeTrailingAd(html, headings[index + 1]?.index ?? html.length);
    // Layout decorations and subheadings cannot make an empty section substantive.
    const body = html.slice(heading.index! + heading[0].length, end)
      .replace(new RegExp(ARTICLE_AD_BLOCK.source, "g"), "")
      .replace(/<h([1-6])\b[^>]*>[\s\S]*?<\/h\1>/gi, "")
      .replace(/<figure\b[^>]*\bdata-article-image="[^"]*"[^>]*>[\s\S]*?<\/figure>/gi, "")
      .replace(/<p>\s*\[##_Image\|[\s\S]*?_##\]\s*<\/p>/g, "")
      .replace(/<[^>]+>/g, "").trim();
    if (!body) continue;
    sections.push({ id: heading[1].match(/\bid="([^"]+)"/)?.[1] ?? "", text, index: heading.index!, end });
  }
  return sections;
}

export function insertArticleAdBlock(html: string, block: string): string {
  const sections = getArticleHtmlSections(html);
  if (sections.length < 3 || !block) return html;
  const targets = [Math.floor(sections.length / 2)];
  if (sections.length >= 4) targets.push(sections.length - 1);
  for (const target of targets.reverse()) {
    const at = sections[target].index;
    html = html.slice(0, at) + `<!--article-ad-->${block}<!--/article-ad-->\n` + html.slice(at);
  }
  return html;
}

export function insertArticleImages(
  html: string,
  primaryBlock: string,
  bodyImages: readonly { slot: BodyImageSlot; html: string }[] = []
): string {
  const sections = getArticleHtmlSections(html);
  const indexes = getBodyImageSectionIndexes(sections.length);
  const insertions = BODY_IMAGE_SLOTS.flatMap((slot) => {
    const index = indexes[slot];
    const block = bodyImages.find((image) => image.slot === slot)?.html;
    return index !== null && block ? [{ at: sections[index].end, block, order: 1 }] : [];
  });
  if (primaryBlock) {
    const paragraph = /<\/p>/i.exec(html);
    insertions.push({ at: paragraph ? paragraph.index + paragraph[0].length : 0, block: primaryBlock, order: 0 });
  }
  for (const { at, block } of insertions.sort((a, b) => b.at - a.at || b.order - a.order)) {
    html = html.slice(0, at) + `\n${block}\n` + html.slice(at);
  }
  return html;
}

// Local thumbnail routes/static images only: never load remote ads or tracking URLs.
export function previewImageBlock(url: string, alt: string, slot: "main" | BodyImageSlot): string {
  if (!/^\/(?!\/)/.test(url) || /[\\\s\u0000-\u001f\u007f]/.test(url)) return "";
  let pathname: string;
  try { pathname = new URL(url, "http://preview.local").pathname; } catch { return ""; }
  if (!/^\/api\/drafts\/\d+\/thumbnails\/(?:main|body1|body2|outro)$/.test(pathname) && !/^\/(?!api\/)[\w/.-]+\.(?:jpg|jpeg|png|webp|gif|svg)$/i.test(pathname)) return "";
  return `<figure data-article-image="${slot}" style="margin:20px 0"><img src="${escapeHtml(url)}" alt="${escapeHtml(alt.trim().slice(0, 120))}" style="display:block;width:100%;height:auto" /></figure>`;
}
