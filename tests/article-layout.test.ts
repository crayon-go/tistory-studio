import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractArticleSections, getBodyImageSectionIndexes, getArticleHtmlSections,
  insertArticleImages, previewImageBlock, withBodyImageSlots, getReadyBodyImageSlots,
  isRelatedPostsHeading, insertArticleAdBlock,
} from "../src/lib/article-layout";
import { buildPublishHtml, buildPublishPreviewHtml } from "../src/lib/publish-plan";
import { insertInArticleAds } from "../src/lib/article-enhance";
import { insertImagesIntoBody, associateBodyImageAlts } from "../src/lib/tistory-publish";
import type { SlotKey, SlotState, ThumbnailCandidate } from "../src/lib/thumbnails-types";

function article(count: number): string {
  return "Introduction.\n\n" + Array.from({ length: count }, (_, i) => `## Section ${i}\n\nContent ${i}.\n\n### Detail ${i}\n\nEnd ${i}.`).join("\n\n") + "\n\n## 함께 보면 좋은 글\n\n[Related](https://example.com)";
}

function ready(key: SlotKey): SlotState {
  return { key, status: "done", candidate: {
    url: `/api/drafts/1/thumbnails/${key}?v=hash&x=1`, altText: `Image ${key} "<&`,
  } as ThumbnailCandidate };
}

function sequence(html: string): string[] {
  return [...html.matchAll(/<h3[^>]*>(.*?)<\/h3>|data-article-image="([^"]+)"|\[##_Image\|([^|]+)\|[^\]]*\]|<!--article-ad-->/g)]
    .map((m) => m[1] ? `section:${m[1]}` : m[2] || m[3] || "ad");
}

describe("shared article layout", () => {
  it("extracts nonempty H2 sections, preserves H3, and ignores fenced headings and related posts", () => {
    const md = "## Empty\n\n## One\n\nText.\n### Detail\nMore.\n```md\n## Fake\n```\n~~~\n## Also fake\n~~~\n## Two\nBody.\n## 함께 보면 좋은 글\nLinks.";
    const sections = extractArticleSections(md);
    assert.deepEqual(sections.map((s) => s.title), ["One", "Two"]);
    assert.match(sections[0].body, /### Detail/);
    assert.match(sections[0].body, /## Fake/);
    assert.deepEqual(extractArticleSections("````md\n```\n## Hidden\n````\n## Visible\nBody.").map((s) => s.title), ["Visible"]);
  });

  it("uses the exact semantic indexes, including short articles", () => {
    for (const count of [0, 1, 2]) assert.deepEqual(getBodyImageSectionIndexes(count), { body1: null, body2: null, outro: null });
    for (const count of [3, 4, 5, 6, 9]) assert.deepEqual(getBodyImageSectionIndexes(count), { body1: 0, body2: Math.floor((count - 1) / 2), outro: count - 1 });
  });

  it("recognizes only complete related-post footer titles, not prose headings", () => {
    for (const title of ["함께 보면 좋은 글", " **관련 글**! ", "관련 포스트", "Related   Posts:"]) {
      assert.equal(isRelatedPostsHeading(title), true, title);
    }
    for (const title of ["관련 글 추천 알고리즘", "함께 보면 좋은 글을 고르는 방법", "Related posts ranking", "관련 글 (추천 원리)"]) {
      assert.equal(isRelatedPostsHeading(title), false, title);
    }
    const md = "## 관련 글 추천 알고리즘\n추천 원리.\n## 다음 단계\n실제 내용.\n## **관련 글**\n링크.\n## Footer tail\nNot content.";
    assert.deepEqual(extractArticleSections(md).map((s) => s.title), ["관련 글 추천 알고리즘", "다음 단계"]);
    assert.deepEqual(getArticleHtmlSections(buildPublishHtml(md, null)).map((s) => s.text), ["관련 글 추천 알고리즘", "다음 단계"]);
  });

  it("infers semantic slots from compact legacy paths before falling back to array order", () => {
    assert.deepEqual(withBodyImageSlots([{ path: "/cache/42/outro.jpg", hash: "outro-hash" }]), [
      { path: "/cache/42/outro.jpg", hash: "outro-hash", slot: "outro" },
    ]);
    assert.deepEqual(withBodyImageSlots([{ path: "/cache/42/body2.jpg" }, { path: "C:\\cache\\42\\outro.jpg" }]).map((image) => image.slot), ["body2", "outro"]);
    assert.deepEqual(withBodyImageSlots([
      { path: "/cache/42/body2.jpg", slot: "body1" as const },
      { path: "/cache/42/not-outro.jpg" },
      { path: "outro.jpg" },
    ]).map((image) => image.slot), ["body1", "body2", "outro"]);
  });

  it("agrees on two substantive sections when other H2s contain only empty fences or headings", () => {
    const md = "## First\nReal content.\n## Empty code\n```js\n \n```\n## Empty diagram\n~~~\n\t\n~~~\n## Headings only\n### Detail\n#### Subdetail\n## Second\nMore content.";
    const generated = extractArticleSections(md);
    const html = buildPublishHtml(md, null);
    const rendered = getArticleHtmlSections(html);
    assert.deepEqual(generated.map((s) => s.title), ["First", "Second"]);
    assert.deepEqual(rendered.map((s) => s.text), generated.map((s) => s.title));
    assert.deepEqual(getBodyImageSectionIndexes(generated.length), { body1: null, body2: null, outro: null });
    assert.equal(insertArticleAdBlock(html, "AD"), html);
    assert.doesNotMatch(insertArticleImages(html, "PRIMARY", [{ slot: "body1", html: "BODY1" }]), /BODY1/);
  });

  it("counts actual code text, including heading syntax, without treating it as a section heading", () => {
    const md = "## Code\n```md\n### Actual code text\n```\n## Markup\n~~~html\n<h4>Actual markup</h4>\n~~~\n## Empty\n```\n```";
    const generated = extractArticleSections(md);
    assert.deepEqual(generated.map((s) => s.title), ["Code", "Markup"]);
    assert.match(generated[0].body, /### Actual code text/);
    assert.deepEqual(getArticleHtmlSections(buildPublishHtml(md, null)).map((s) => s.text), ["Code", "Markup"]);
  });

  it("does not count primary images or ad placeholders as content inside an otherwise empty section", () => {
    const html = '<h3 id="empty">Empty</h3><p></p><h4>Heading only</h4><h3 id="one">One</h3><p>Body one.</p><h3 id="two">Two</h3><p>Body two.</p>';
    const primary = "[##_Image|main|{}_##]";
    const published = insertImagesIntoBody(html, primary, []);
    const preview = insertArticleImages(html, previewImageBlock("/api/drafts/1/thumbnails/main", "Main", "main"));
    for (const output of [published, preview]) {
      assert.deepEqual(getArticleHtmlSections(output).map((s) => s.text), ["One", "Two"]);
      assert.equal(insertArticleAdBlock(output, "AD"), output);
    }
    const ad = '<!--article-ad--><div data-article-ad="placeholder">Advertisement</div><!--/article-ad-->';
    const decorated = html.replace("<p></p>", `${ad}<p>${primary}</p>`);
    assert.deepEqual(getArticleHtmlSections(decorated).map((s) => s.text), ["One", "Two"]);
  });

  it("keeps section counts and trailing-ad boundaries stable after primary/body image insertion", () => {
    const html = buildPublishHtml(article(4), null);
    for (const marked of [true, false]) {
      const ads = insertInArticleAds(html, { clientId: "test", slotId: "test" });
      const source = marked ? ads : ads.replace(/<!--\/?article-ad-->/g, "");
      const published = insertImagesIntoBody(source, "[##_Image|main|{}_##]", [
        "[##_Image|body1|{}_##]", "[##_Image|body2|{}_##]", "[##_Image|outro|{}_##]",
      ]);
      const sections = getArticleHtmlSections(published);
      assert.deepEqual(sections.map((s) => s.text), ["Section 0", "Section 1", "Section 2", "Section 3"]);
      assert.ok(published.indexOf("[##_Image|body2") < sections[1].end);
      assert.ok(sections[1].end <= published.indexOf('<ins class="adsbygoogle"'));
      assert.ok(sections.every((s) => s.end >= s.index));
    }
  });

  for (const count of [1, 2, 3, 4, 5, 6]) {
    it(`keeps preview and publisher image/ad placement identical for ${count} sections`, () => {
      const slots = (["main", "body1", "body2", "outro"] as const).map(ready);
      const md = article(count);
      const html = buildPublishHtml(md, null);
      assert.equal(getArticleHtmlSections(html).length, count);
      const preview = buildPublishPreviewHtml(md, null, { slots, selectedThumbnailKey: "main", adsenseEnabled: true });
      const published = insertImagesIntoBody(insertInArticleAds(html, { clientId: "test-client", slotId: "test-slot" }), "[##_Image|main|{}_##]", ["body1", "body2", "outro"].map((key) => `[##_Image|${key}|{}_##]`));
      assert.deepEqual(sequence(preview), sequence(published));
      assert.doesNotMatch(preview, /<script|<ins|adsbygoogle|data-ad-client|data-ad-slot|test-client|test-slot/);
      assert.equal((preview.match(/data-article-image=/g) ?? []).length, count < 3 ? 1 : 4);
      assert.equal((preview.match(/data-article-ad=/g) ?? []).length, count < 3 ? 0 : count === 3 ? 1 : 2);
      if (count >= 3) {
        assert.ok(preview.indexOf('data-article-image="body1"') > preview.indexOf("End 0."));
        assert.ok(preview.indexOf('data-article-image="body2"') > preview.indexOf(`End ${Math.floor((count - 1) / 2)}.`));
        assert.ok(preview.indexOf('data-article-image="outro"') > preview.indexOf(`End ${count - 1}.`));
        assert.ok(preview.indexOf('data-article-image="outro"') < preview.indexOf('<h3 id="함께'));
        assert.ok(preview.indexOf('data-article-image="body1"') < preview.indexOf("<!--article-ad-->"));
      }
    });
  }

  it("keeps partial slots semantic across failed verification/upload and preserves alt association", () => {
    const queued = withBodyImageSlots([ { slot: undefined, alt: "first" }, { slot: undefined, alt: "middle" }, { slot: undefined, alt: "last" } ]);
    const survivors = queued.slice(1);
    assert.deepEqual(survivors.map((s) => s.slot), ["body2", "outro"]);
    const placeholders = associateBodyImageAlts(["body2", "outro"].map((s) => `[##_Image|${s}|{}_##]`), survivors);
    const html = insertImagesIntoBody(buildPublishHtml(article(5), null), "MAIN", survivors.map((image, i) => ({ slot: image.slot, placeholder: placeholders[i] })));
    assert.ok(html.indexOf("[##_Image|body2") > html.indexOf("End 2."));
    assert.ok(html.indexOf("[##_Image|outro") > html.indexOf("End 4."));
    assert.match(html, /body2\|\{"alt":"middle"\}/);
  });

  it("places images before ads already stored in an unmarked legacy snapshot", () => {
    const html = insertInArticleAds(buildPublishHtml(article(3), null), { clientId: "test", slotId: "test" }).replace(/<!--\/?article-ad-->/g, "");
    const out = insertArticleImages(html, "MAIN", [{ slot: "body1", html: "BODY1" }]);
    assert.ok(out.indexOf("End 0.") < out.indexOf("BODY1"));
    assert.ok(out.indexOf("BODY1") < out.indexOf('<ins class="adsbygoogle"'));
  });

  it("sorts keyed images by semantic slot, deduplicates them, and keeps a shared ad boundary after the image", () => {
    const md = article(4);
    const out = insertImagesIntoBody(insertInArticleAds(buildPublishHtml(md, null), { clientId: "test", slotId: "test" }), "[##_Image|main|{}_##]", [
      { slot: "outro", placeholder: "[##_Image|outro|{}_##]" },
      { slot: "body2", placeholder: "[##_Image|body2|{}_##]" },
      { slot: "body1", placeholder: "[##_Image|body1|{}_##]" },
      { slot: "body2", placeholder: "DUPLICATE" },
    ]);
    assert.deepEqual(sequence(out), ["main", "section:Section 0", "body1", "section:Section 1", "body2", "ad", "section:Section 2", "ad", "section:Section 3", "outro", "section:함께 보면 좋은 글"]);
    assert.doesNotMatch(out, /DUPLICATE/);
  });

  it("ignores pending/failed stale candidates, empty alts, and missing slots without shifting survivors", () => {
    const slots: SlotState[] = [{ ...ready("body1"), status: "pending" }, ready("body2"), { ...ready("outro"), status: "failed" }];
    assert.deepEqual(getReadyBodyImageSlots(slots).map((s) => s.key), ["body2"]);
    const preview = buildPublishPreviewHtml(article(5), null, { slots, selectedThumbnailKey: null, adsenseEnabled: false });
    assert.deepEqual(sequence(preview).filter((x) => !x.startsWith("section:")), ["body2"]);
    assert.ok(preview.indexOf('data-article-image="body2"') > preview.indexOf("End 2."));
  });

  it("only renders supported local URLs and escapes source and alt attributes", () => {
    for (const url of ["https://example.com/ad.jpg", "//example.com/ad.jpg", "/\\example.com/a.jpg", "javascript:alert(1)", "data:image/svg+xml,test", "/api/health", "/api/health/a.jpg", "/api/drafts/1/thumbnails", "/api/drafts/1/thumbnails/main\n"]) assert.equal(previewImageBlock(url, "alt", "main"), "");
    const block = previewImageBlock('/api/drafts/1/thumbnails/main?v=a&x="bad', '\"><script>bad</script>', "main");
    assert.match(block, /&amp;x=&quot;bad/);
    assert.match(block, /alt="&quot;&gt;&lt;script&gt;/);
    assert.doesNotMatch(block, /<script|onerror=/);
  });
});
