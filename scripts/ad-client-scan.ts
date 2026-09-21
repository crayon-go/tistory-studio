import "../envConfig";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { blogUrl } from "../src/lib/blog-url";
import { dataDir } from "../src/lib/db";
import { AD_SLOT, SOURCE_AD_CLIENT, TARGET_AD_CLIENT, correctAdClient, extractPublishedBody } from "../src/lib/ad-client-correction";

const root = blogUrl().replace(/\/$/, "");
const origin = new URL(root).origin;
const out = path.join(dataDir(), "ad-client-corrections", new Date().toISOString().replace(/[:.]/g, "-"));

async function get(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

async function main() {
  const visited = new Set<string>();
  const pages = new Set<string>();
  async function sitemap(url: string) {
    if (visited.has(url)) return;
    if (visited.size >= 20 || new URL(url).origin !== origin) throw new Error("Unexpected sitemap scope");
    visited.add(url);
    const xml = await get(url);
    const urls = [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*<\/loc>/g)]
      .map(m => m[1].replace(/&amp;/g, "&"));
    for (const value of urls) {
      const found = new URL(value);
      if (found.origin !== origin) throw new Error("Foreign URL in sitemap");
      if (/<sitemapindex\b/.test(xml)) await sitemap(found.href);
      else if (/^\/(?:[1-9]\d*|entry\/[^/]+)\/?$/.test(found.pathname)) pages.add(found.href);
    }
  }
  await sitemap(`${root}/sitemap.xml`);
  if (!pages.size || pages.size > 2000) throw new Error(`Unexpected page count ${pages.size}`);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const rows: Record<string, unknown>[] = [];
  const queue = [...pages];
  let index = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (index < queue.length) {
      const url = queue[index++];
      const key = createHash("sha256").update(url).digest("hex").slice(0, 16);
      try {
        const html = await get(url);
        const body = extractPublishedBody(html);
        const result = correctAdClient(body);
        if (!result.ok) throw new Error(result.error!);
        const row = { url, replacements: result.replacements, alreadyCorrect: result.alreadyCorrect,
          title: html.match(/<title>([\s\S]*?)<\/title>/i)?.[1],
          publicBodyHash: createHash("sha256").update(body).digest("hex"), backup: null as string | null };
        if (result.replacements) {
          row.backup = `${key}.public.html`;
          fs.writeFileSync(path.join(out, row.backup), html, { flag: "wx", mode: 0o600 });
        }
        rows.push(row);
      } catch (error) {
        rows.push({ url, error: error instanceof Error ? error.message : String(error) });
      }
      if (rows.length % 50 === 0) console.log(`Scanned ${rows.length}/${queue.length}`);
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }));
  rows.sort((a, b) => String(a.url).localeCompare(String(b.url), undefined, { numeric: true }));
  const manifest = { scannedAt: new Date().toISOString(), blog: root,
    sourceClient: SOURCE_AD_CLIENT, targetClient: TARGET_AD_CLIENT, slot: AD_SLOT,
    summary: { scanned: rows.length, targets: rows.filter(r => Number(r.replacements) > 0).length,
      replacements: rows.reduce((sum, r) => sum + Number(r.replacements ?? 0), 0),
      errors: rows.filter(r => r.error).length }, pages: rows };
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ out, ...manifest.summary, errors: rows.filter(r => r.error) }, null, 2));
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
