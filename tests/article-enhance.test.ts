import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { insertToc, insertInArticleAds } from "../src/lib/article-enhance";
import { mdToHtml } from "../src/lib/markdown";

const md = [
  "리드 문단입니다.",
  "",
  "## 먼저 확인할 것",
  "본문 A",
  "",
  "## 원인 진단",
  "본문 B",
  "",
  "## 해결 단계",
  "본문 C",
  "",
  "## 자주 막히는 부분",
  "본문 D",
  "",
  "## 정리하고 넘어가기",
  "본문 E",
  "",
  "## 함께 보면 좋은 글",
  "- [링크](https://example.com)",
].join("\n");

const AD_CFG = { clientId: "ca-pub-123", slotId: "9876543210" };

describe("article-enhance", () => {
  describe("insertToc", () => {
    it("inserts a TOC box before the first section heading", () => {
      const html = insertToc(mdToHtml(md));

      const tocIdx = html.indexOf("목차");
      const firstH3 = html.indexOf("<h3");
      assert.ok(tocIdx >= 0, "목차 박스가 있어야 함");
      assert.ok(tocIdx < firstH3, "목차가 첫 섹션 앞에 있어야 함");
      // 앵커 링크가 실제 헤딩 id와 일치
      assert.match(html, /<a href="#먼저-확인할-것"/);
    });

    it("excludes the related-posts section and skips short articles", () => {
      const html = insertToc(mdToHtml(md));
      assert.equal(html.includes('href="#함께-보면-좋은-글"'), false);

      const short = insertToc(mdToHtml("리드.\n\n## 하나\n본문\n\n## 둘\n본문"));
      assert.equal(short.includes("목차"), false);
    });
  });

  describe("insertInArticleAds", () => {
    it("inserts mid and bottom ads before section headings", () => {
      const html = insertInArticleAds(mdToHtml(md), AD_CFG);

      const ads = html.match(/data-ad-layout="in-article"/g) ?? [];
      assert.equal(ads.length, 2);
      assert.match(html, /data-ad-client="ca-pub-123"/);
      assert.match(html, /data-ad-slot="9876543210"/);
      // 광고가 '함께 보면 좋은 글' 뒤로 가면 안 됨
      const lastAd = html.lastIndexOf("adsbygoogle");
      const related = html.indexOf("함께 보면 좋은 글");
      assert.ok(lastAd < related);
    });

    it("skips when config is missing or article is too short", () => {
      const noCfg = insertInArticleAds(mdToHtml(md), null);
      assert.equal(noCfg.includes("adsbygoogle"), false);

      const short = insertInArticleAds(
        mdToHtml("리드.\n\n## 하나\n본문\n\n## 둘\n본문"),
        AD_CFG
      );
      assert.equal(short.includes("adsbygoogle"), false);
    });

    it("inserts only one ad for 3-section articles", () => {
      const three = mdToHtml("리드.\n\n## 하나\n본문\n\n## 둘\n본문\n\n## 셋\n본문");
      const html = insertInArticleAds(three, AD_CFG);
      assert.equal((html.match(/data-ad-layout="in-article"/g) ?? []).length, 1);
    });
  });
});
