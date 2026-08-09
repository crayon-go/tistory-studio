import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  countBodyImages,
  postIdFromUrl,
  replaceIntroParagraph,
  editSafetyViolations,
  stripLeadingBlockquotes,
} from "../src/lib/post-edit-rewrite";

describe("postIdFromUrl", () => {
  it("extracts numeric post id", () => {
    assert.equal(postIdFromUrl("https://example.tistory.com/224"), 224);
    assert.equal(postIdFromUrl("https://example.tistory.com/m/248"), 248);
    assert.equal(postIdFromUrl("https://example.tistory.com/248?foo=1"), 248);
  });
  it("returns null when no id", () => {
    assert.equal(postIdFromUrl("https://example.tistory.com/category/일상"), null);
  });
});

describe("countBodyImages", () => {
  it("counts tistory placeholders and img tags", () => {
    const html = `<p>[##_Image|kage@abc|...|_##]</p><p>글</p><p><img src="x.jpg"></p>`;
    assert.equal(countBodyImages(html), 2);
  });
});

describe("replaceIntroParagraph", () => {
  const body = [
    "<p>[##_Image|kage@main|data-img|_##]</p>",
    "<p>안녕하세요 여러분! 오늘은 쉑쉑버거 다녀온 후기를 공유합니다. 정말 맛있었어요.</p>",
    "<p>매장은 1층에 있습니다.</p>",
  ].join("\n");

  it("replaces the first real text paragraph, not the image one", () => {
    const out = replaceIntroParagraph(body, "용산 쉑쉑버거 아이파크몰점 방문 후기입니다.");
    assert.equal(out.replaced, true);
    assert.match(out.body, /용산 쉑쉑버거 아이파크몰점 방문 후기입니다\./);
    // 이미지 placeholder 문단은 보존
    assert.match(out.body, /\[##_Image\|kage@main/);
    assert.equal(out.imagesAfter, out.imagesBefore);
    // 둘째 문단(매장은 1층)은 그대로
    assert.match(out.body, /매장은 1층에 있습니다\./);
  });

  it("escapes html-sensitive chars in the new intro", () => {
    const out = replaceIntroParagraph(body, "가격 <8400원> & 더블");
    assert.match(out.body, /가격 &lt;8400원&gt; &amp; 더블/);
  });

  it("inserts intro after a leading image paragraph when no lead text paragraph exists", () => {
    const imageOnly = "<p>[##_Image|x|_##]</p><p>짧음</p>";
    const out = replaceIntroParagraph(imageOnly, "새 도입부");
    assert.equal(out.replaced, true);
    // 선두 이미지 문단은 그대로 유지되고, 그 다음에 새 도입부가 들어가야 한다.
    assert.match(out.body, /^<p>\[##_Image\|x\|_##\]<\/p>\s*<p>새 도입부<\/p>/);
    assert.equal(out.imagesAfter, out.imagesBefore);
  });

  it("replaces the lead paragraph, never a paragraph inside a later section", () => {
    const body = [
      "<p>[##_Image|kage@main|_##]</p>",
      "<h2>첫 번째 섹션 제목</h2>",
      "<p>이 문단은 섹션 안에 있으므로 절대 교체되면 안 됩니다. 충분히 긴 텍스트입니다.</p>",
    ].join("\n");
    // 리드 영역(첫 h2 이전)에 텍스트 문단이 없음 → 맨 앞(이미지 다음)에 삽입돼야 한다.
    const out = replaceIntroParagraph(body, "맨 앞에 와야 하는 새 도입부입니다.");
    assert.equal(out.replaced, true);
    assert.match(out.body, /^<p>\[##_Image\|kage@main\|_##\]<\/p>\s*<p>맨 앞에 와야 하는 새 도입부입니다\.<\/p>/);
    // 섹션 안 문단은 그대로 보존
    assert.match(out.body, /<p>이 문단은 섹션 안에 있으므로 절대 교체되면 안 됩니다\. 충분히 긴 텍스트입니다\.<\/p>/);
  });

  it("does not touch a mid-section paragraph even when the lead zone is empty", () => {
    const body = "<h2>제목</h2>\n<p>섹션 본문 문단입니다. 길이는 충분합니다 여기 텍스트가 더 있습니다.</p>";
    const out = replaceIntroParagraph(body, "새 도입부 텍스트");
    // 맨 앞에 새 도입부가 삽입되고, 기존 섹션 문단은 보존
    assert.match(out.body, /^<p>새 도입부 텍스트<\/p>/);
    assert.match(out.body, /<p>섹션 본문 문단입니다\./);
  });
});

describe("stripLeadingBlockquotes", () => {
  it("removes consecutive leading blockquotes (TL;DR 블록)", () => {
    const body =
      '<blockquote style="x"><b>TL;DR</b></blockquote>\n<blockquote style="x">요약 본문입니다.</blockquote>\n<p>실제 도입부 문단입니다.</p>';
    const out = stripLeadingBlockquotes(body);
    assert.equal(out.removed, 2);
    assert.ok(out.body.startsWith("<p>실제 도입부"));
    assert.doesNotMatch(out.body, /TL;DR/);
  });

  it("stops at the first non-blockquote block", () => {
    const body = "<blockquote>요약</blockquote><p>문단</p><blockquote>중간 인용</blockquote>";
    const out = stripLeadingBlockquotes(body);
    assert.equal(out.removed, 1);
    // 본문 중간의 blockquote는 보존
    assert.match(out.body, /중간 인용/);
  });

  it("returns unchanged when there is no leading blockquote", () => {
    const body = "<p>그냥 도입부</p><h2>섹션</h2>";
    const out = stripLeadingBlockquotes(body);
    assert.equal(out.removed, 0);
    assert.equal(out.body, body);
  });
});

describe("editSafetyViolations", () => {
  it("flags image loss", () => {
    const v = editSafetyViolations({
      bodyBefore: "x".repeat(1000),
      bodyAfter: "x".repeat(1000),
      imagesBefore: 16,
      imagesAfter: 10,
    });
    assert.equal(v.length, 1);
    assert.match(v[0], /이미지 손실/);
  });

  it("flags body shrink below 60%", () => {
    const v = editSafetyViolations({
      bodyBefore: "x".repeat(1000),
      bodyAfter: "x".repeat(500),
      imagesBefore: 5,
      imagesAfter: 5,
    });
    assert.ok(v.some((m) => /비정상적으로 짧아짐/.test(m)));
  });

  it("passes a normal title/intro-only edit", () => {
    const v = editSafetyViolations({
      bodyBefore: "x".repeat(1000),
      bodyAfter: "x".repeat(1010),
      imagesBefore: 16,
      imagesAfter: 16,
    });
    assert.deepEqual(v, []);
  });
});
