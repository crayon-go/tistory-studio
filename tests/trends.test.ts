import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildNaverKeywordGroupBatches,
  NAVER_KEYWORD_GROUPS,
  OFFICIAL_TREND_FEEDS,
  anthropicNewsHtmlToTrendItems,
  naverResultToTrendItem,
  officialRssToTrendItems,
} from "../src/lib/trends";

describe("trends", () => {
  it("keeps a broad Naver DataLab keyword portfolio", () => {
    assert.ok(NAVER_KEYWORD_GROUPS.length >= 25);
    assert.ok(NAVER_KEYWORD_GROUPS.some((group) => group.groupName === "AI 가격"));
    assert.ok(NAVER_KEYWORD_GROUPS.some((group) => group.groupName === "개발 오류"));
    assert.ok(NAVER_KEYWORD_GROUPS.every((group) => group.keywords.length >= 3));
  });

  it("batches Naver DataLab groups within the API limit", () => {
    const batches = buildNaverKeywordGroupBatches(NAVER_KEYWORD_GROUPS);

    assert.ok(batches.length > 1);
    assert.ok(batches.every((batch) => batch.length <= 5));
    assert.equal(
      batches.reduce((sum, batch) => sum + batch.length, 0),
      NAVER_KEYWORD_GROUPS.length
    );
  });

  it("converts Naver trend ratios into directional metadata", () => {
    const item = naverResultToTrendItem({
      title: "AI 가격",
      data: [
        { period: "2026-06-01", ratio: 20 },
        { period: "2026-06-08", ratio: 40 },
      ],
    });

    assert.equal(item?.source, "naver");
    assert.equal(item?.text, "AI 가격");
    assert.ok(item?.meta?.includes("급상승"));
  });

  it("keeps official trend feeds for primary AI/dev sources", () => {
    const names = OFFICIAL_TREND_FEEDS.map((feed) => feed.name);

    assert.ok(names.includes("OpenAI"));
    assert.ok(names.includes("Anthropic"));
    assert.ok(names.includes("Cloudflare"));
  });

  it("converts official RSS items into trend signals", () => {
    const items = officialRssToTrendItems(
      { name: "OpenAI", url: "https://example.com/rss" },
      `<rss><channel><item><title>New developer model API update</title><link>https://example.com/a</link><pubDate>Today</pubDate></item><item><title>Company picnic</title><link>https://example.com/b</link></item></channel></rss>`
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].source, "official");
    assert.ok(items[0].text.includes("OpenAI"));
  });

  it("extracts Anthropic official news from embedded page data", () => {
    const items = anthropicNewsHtmlToTrendItems(
      `<a href="/news/claude-opus-4-6"><time>Feb 5, 2026</time><h4>Introducing Claude Opus 4.6</h4></a>`
    );

    assert.equal(items.length, 1);
    assert.equal(items[0].source, "official");
    assert.ok(items[0].text.includes("Anthropic"));
  });
});
