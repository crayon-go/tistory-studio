import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AFFILIATE_DISCLOSURE,
  countAdsForSlot,
  insertAffiliateCta,
  insertInArticleAds,
  insertRetroInArticleAds,
  insertToc,
} from "../src/lib/article-enhance";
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

    it("does not let related links, empty headings or H3 details inflate ad targets", () => {
      const html = mdToHtml("## Empty\n\n## One\nBody.\n### Detail\nMore.\n## Two\nBody.\n## 함께 보면 좋은 글\nLinks.");
      assert.equal(insertInArticleAds(html, AD_CFG), html);
      assert.equal(insertToc(html, 3), html);
    });
  });

  // 소급 삽입은 '이미 발행된 옛 글'을 상대한다. 옛 글의 본문은 mdToHtml의 현재 출력과
  // 다르다 — 섹션이 <h2>이고 앵커 id가 없다. 그래서 별도 경로/테스트가 필요하다.
  const legacyBody = [
    "<p>리드 문단입니다.</p>",
    "<h2>먼저 확인할 것</h2><p>본문 A</p>",
    "<h2>원인 진단</h2><p>본문 B</p>",
    "<h2>해결 단계</h2><p>본문 C</p>",
    "<h2>정리하고 넘어가기</h2><p>본문 E</p>",
    "<h2>함께 보면 좋은 글</h2><p><a href='https://example.com'>링크</a></p>",
  ].join("\n");

  describe("insertRetroInArticleAds", () => {
    it("inserts ads into legacy h2 bodies that have no anchor ids", () => {
      const result = insertRetroInArticleAds(legacyBody, AD_CFG);

      assert.equal(result.skipped, null);
      assert.equal(result.inserted, 2);
      assert.equal(countAdsForSlot(result.html, AD_CFG.slotId), 2);
      // 관련글 섹션 뒤로 광고가 밀려나면 안 됨
      assert.ok(result.html.lastIndexOf("adsbygoogle") < result.html.indexOf("함께 보면 좋은 글"));
    });

    it("is idempotent — a second run adds nothing", () => {
      const once = insertRetroInArticleAds(legacyBody, AD_CFG);
      const twice = insertRetroInArticleAds(once.html, AD_CFG);

      assert.equal(twice.skipped, "already");
      assert.equal(twice.inserted, 0);
      assert.equal(twice.html, once.html);
    });

    it("reports why it skipped instead of silently returning the input", () => {
      assert.equal(insertRetroInArticleAds(legacyBody, null).skipped, "no_config");
      assert.equal(
        insertRetroInArticleAds("<p>리드</p><h2>하나</h2><p>본문</p>", AD_CFG).skipped,
        "too_few_sections"
      );
    });

    it("does not confuse another publisher's ad unit for ours", () => {
      // 티스토리가 자기 애드센스 유닛을 페이지에 넣는다. slot이 다르면 내 광고가 아니다.
      const withPlatformAd = `${legacyBody}<ins class="adsbygoogle" data-ad-slot="1111111111"></ins>`;
      const result = insertRetroInArticleAds(withPlatformAd, AD_CFG);
      assert.equal(result.skipped, null);
      assert.equal(countAdsForSlot(result.html, AD_CFG.slotId), 2);
    });
  });

  describe("insertAffiliateCta", () => {
    const cta = { label: "실시간 최저가 확인", url: "https://example.com/?tag=x&y=1", note: "설명" };

    it("puts the CTA after the intro with disclosure and sponsored rel", () => {
      const result = insertAffiliateCta(legacyBody, cta);

      assert.equal(result.inserted, 1);
      assert.ok(result.html.includes(AFFILIATE_DISCLOSURE), "대가성 고지 누락");
      assert.match(result.html, /rel="nofollow sponsored noopener"/);
      // 도입부 뒤 · 첫 섹션 앞
      const ctaIdx = result.html.indexOf("실시간 최저가 확인");
      assert.ok(result.html.indexOf("리드 문단") < ctaIdx);
      assert.ok(ctaIdx < result.html.indexOf("먼저 확인할 것"));
      // URL의 & 가 속성 안에서 이스케이프되어야 함
      assert.match(result.html, /href="https:\/\/example\.com\/\?tag=x&amp;y=1"/);
    });

    it("is idempotent and refuses empty links", () => {
      const once = insertAffiliateCta(legacyBody, cta);
      assert.equal(insertAffiliateCta(once.html, cta).skipped, "already");
      assert.equal(insertAffiliateCta(legacyBody, { label: "", url: "" }).skipped, "no_config");
    });

    it("appends to the end when the body has no headings", () => {
      const result = insertAffiliateCta("<p>헤딩 없는 짧은 글</p>", cta);
      assert.equal(result.inserted, 1);
      assert.ok(result.html.indexOf("헤딩 없는") < result.html.indexOf("실시간 최저가 확인"));
    });
  });
});
