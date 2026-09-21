import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mdToHtml, stripLeadingSummary } from "../src/lib/markdown";
import { relatedPostsMarkdown } from "../src/lib/internal-links";
import { buildPublishHtml } from "../src/lib/publish-plan";

describe("markdown", () => {
  it("preserves leading answers and quotes", () => {
    const md = [
      "> 첫 요약입니다.",
      "> 이어지는 요약입니다.",
      "",
      "본문 첫 문단입니다.",
      "",
      "> 본문 인용은 유지됩니다.",
    ].join("\n");

    assert.equal(stripLeadingSummary(md), md);
  });

  it("keeps ordered numbering across blank lines and honors explicit starting numbers", () => {
    const html = mdToHtml("1. 첫 단계\n\n2. 둘째 단계\n\n\n3. 셋째 단계\n\n문단\n\n7. 이어서\n\n8. 마지막");
    assert.equal((html.match(/<ol(?:>| )/g) ?? []).length, 2);
    assert.match(html, /<ol>\n<li>첫 단계<\/li>\n<li>둘째 단계<\/li>\n<li>셋째 단계<\/li>\n<\/ol>/);
    assert.match(html, /<ol start="7">\n<li>이어서<\/li>\n<li>마지막<\/li>/);
    assert.match(html, /<\/ol>\n<p>문단<\/p>/);
  });

  it("renders fenced checklists as styled checklist items", () => {
    const html = mdToHtml(["```", "- [ ] 준비", "- [x] 완료", "```"].join("\n"));

    assert.match(html, /☐/);
    assert.match(html, /☑/);
    assert.match(html, /<ul style=/);
  });

  it("escapes code block content", () => {
    const html = mdToHtml(["```html", "<script>alert(1)</script>", "```"].join("\n"));

    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.equal(html.includes("<script>alert(1)</script>"), false);
  });

  it("nests unordered lists inside their parent list item", () => {
    const html = mdToHtml(["- 상위 항목", "  - 하위 A", "  - 하위 B", "- 다음 상위"].join("\n"));

    assert.equal(html, [
      "<ul>",
      "<li>상위 항목",
      "<ul>",
      "<li>하위 A</li>",
      "<li>하위 B</li>",
      "</ul>",
      "</li>",
      "<li>다음 상위</li>",
      "</ul>",
    ].join("\n"));
  });

  it("nests ordered lists inside unordered parent items", () => {
    const html = mdToHtml(["- 상위", "  1. 번호 하나", "  2. 번호 둘", "- 상위 둘"].join("\n"));

    assert.equal(html, [
      "<ul>",
      "<li>상위",
      "<ol>",
      "<li>번호 하나</li>",
      "<li>번호 둘</li>",
      "</ol>",
      "</li>",
      "<li>상위 둘</li>",
      "</ul>",
    ].join("\n"));
  });

  it("closes deep mixed lists in parent-item order and supports type changes", () => {
    const html = mdToHtml([
      "1. 루트",
      "  - 하위",
      "    1. 손자",
      "  1. 유형 전환",
      "2. 다음 루트",
    ].join("\n"));

    assert.equal(html, [
      "<ol>",
      "<li>루트",
      "<ul>",
      "<li>하위",
      "<ol>",
      "<li>손자</li>",
      "</ol>",
      "</li>",
      "</ul>",
      "<ol>",
      "<li>유형 전환</li>",
      "</ol>",
      "</li>",
      "<li>다음 루트</li>",
      "</ol>",
    ].join("\n"));
  });

  it("merges consecutive blockquote lines into a single blockquote", () => {
    const html = mdToHtml(["> 첫 줄입니다.", "> 둘째 줄입니다."].join("\n"));

    assert.equal((html.match(/<blockquote/g) ?? []).length, 1);
    assert.match(html, /첫 줄입니다\.<br>둘째 줄입니다\./);
  });

  it("renders bare checklists outside fences as styled checklist items", () => {
    const html = mdToHtml(["- [x] 완료한 일", "- [ ] 남은 일"].join("\n"));

    assert.match(html, /☑/);
    assert.match(html, /☐/);
    assert.match(html, /<ul style=/);
    assert.equal(html.includes("<li>[x]"), false);
  });

  it("closes lists before headings and paragraphs", () => {
    const html = mdToHtml(["- 항목", "", "## 소제목", "", "문단입니다."].join("\n"));

    assert.match(html, /<\/ul>\n<h3 id="[^"]+">소제목<\/h3>/);
    assert.match(html, /<p>문단입니다\.<\/p>/);
  });

  it("demotes headings one level (## → h3) to keep post title as the only h2", () => {
    const html = mdToHtml(["## 섹션", "### 하위 섹션", "###### 최하위"].join("\n"));

    assert.match(html, /<h3 id="[^"]+">섹션<\/h3>/);
    assert.match(html, /<h4 id="[^"]+">하위 섹션<\/h4>/);
    // h6은 더 내려갈 곳이 없으므로 h6 유지
    assert.match(html, /<h6 id="[^"]+">최하위<\/h6>/);
  });

  it("gives headings anchor ids, deduplicating repeats", () => {
    const html = mdToHtml(["## 자주 묻는 질문", "## 자주 묻는 질문"].join("\n"));

    assert.match(html, /id="자주-묻는-질문"/);
    assert.match(html, /id="자주-묻는-질문-2"/);
  });

  it("wraps tables in a horizontal-scroll container for mobile", () => {
    const html = mdToHtml(
      ["| A | B | C | D | E |", "|---|---|---|---|---|", "| 1 | 2 | 3 | 4 | 5 |"].join("\n")
    );

    assert.match(html, /<div style="overflow-x:auto[^"]*">\n<table/);
    assert.match(html, /<\/table><\/div>/);
  });

  it("allows web and controlled relative links", () => {
    const html = mdToHtml(
      "[웹](https://example.com/path?q=1) [위치](#section) [상대](../guide)"
    );

    assert.match(html, /href="https:\/\/example\.com\/path\?q=1"/);
    assert.match(html, /href="#section"/);
    assert.match(html, /href="\.\.\/guide"/);
  });

  it("renders real related-post titles with brackets and literal Markdown punctuation", () => {
    const title = "Claude [API] **비교** `코드` <예시> \\설정";
    const markdown = relatedPostsMarkdown([{ title, url: "https://example.com/entry/guide(test)", reason: "주제 일치" }]);
    const html = buildPublishHtml(markdown, null);
    assert.match(html, /<a href="https:\/\/example.com\/entry\/guide%28test%29">Claude \[API\] \*\*비교\*\* `코드` &lt;예시&gt; \\설정<\/a>/);
    assert.doesNotMatch(html, /<strong>|<code|MARKDOWNINLINE/);
  });

  it("does not turn examples inside inline code into links or emphasis", () => {
    const html = mdToHtml("`[예시](https://example.com) **문자** \\*` [**강조**](https://example.com/a_b_c)");
    assert.match(html, />\[예시\]\(https:\/\/example.com\) \*\*문자\*\* \\\*<\/code>/);
    assert.match(html, /<a href="https:\/\/example.com\/a_b_c"><strong>강조<\/strong><\/a>/);
    assert.equal((html.match(/<a /g) ?? []).length, 1);
    assert.doesNotMatch(mdToHtml('[예시](https://example.com/`" onmouseover="bad`)'), /<a |onmouseover="/);
  });

  it("renders active or ambiguous link schemes as plain text", () => {
    const html = mdToHtml(
      "[스크립트](javascript:alert(1)) [데이터](data:text/html,test) [우회](java script:alert(1))"
    );

    assert.equal(html.includes("javascript:"), false);
    assert.equal(html.includes("data:text"), false);
    assert.equal(html.includes("href="), false);
    assert.match(html, /스크립트/);
    assert.match(html, /데이터/);
    assert.match(html, /우회/);
  });
});
