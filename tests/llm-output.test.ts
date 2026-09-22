import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectModelText, fencedCodeBlocks, pickXmlTag } from "../src/lib/llm-output";

describe("llm-output", () => {
  it("extracts a plain XML tag", () => {
    assert.equal(pickXmlTag("<title>테스트 제목</title>", "title"), "테스트 제목");
  });

  it("extracts tags wrapped in an XML code fence", () => {
    const text = ["```xml", "<title>코드펜스 제목</title>", "```"].join("\n");

    assert.equal(pickXmlTag(text, "title"), "코드펜스 제목");
  });

  it("accepts tag attributes and different casing", () => {
    assert.equal(pickXmlTag('<Title lang="ko">속성 제목</Title>', "title"), "속성 제목");
  });

  it("returns an empty string when the tag is absent", () => {
    assert.equal(pickXmlTag("<body>본문</body>", "title"), "");
  });

  it("preserves unescaped Markdown rather than parsing it as XML", () => {
    const body = 'A & B < C\n\n<div data-value="x">HTML</div>\n\n[link](https://example.test?a=1&b=2)';
    assert.equal(pickXmlTag(`<body>\n${body}\n</body>`, "body"), body);
  });

  it("ignores framing tags in backtick, tilde, and long fenced examples", () => {
    for (const marker of ["```", "~~~", "````", "~~~~~"]) {
      const body = `Intro\n\n${marker}html\n<body>example</body>\n</body>\n${marker}\n\nThe rest of the article.`;
      assert.equal(pickXmlTag(`<body>\n${body}\n</body>`, "body"), body);
    }
    const inline = "```html\n</body>\n```\n\nAfter the example.";
    assert.equal(pickXmlTag(`<body>${inline}\n</body>`, "body"), inline);
  });

  it("preserves fence bytes including indentation, CRLF, and closing spaces", () => {
    const body = "  ~~~~html\r\n</body>\r\n~~~\r\nunchanged\r\n  ~~~~~  ";
    assert.equal(pickXmlTag(`<body>\r\n${body}\r\n</body>`, "body"), body);
    assert.deepEqual(fencedCodeBlocks(body), [body]);
  });

  it("accepts final backtick and tilde fences adjacent to the outer close without changing bytes", () => {
    for (const marker of ["```", "~~~", "````", "~~~~~"]) {
      const body = `Intro\n${marker}text\nexample\n${marker}`;
      assert.equal(pickXmlTag(`<body>${body}</body>`, "body"), body);
      const literal = `Intro\n${marker}html\n<body>example</body>\n</body>\n${marker}`;
      assert.equal(pickXmlTag(`<body>${literal}</body>`, "body"), literal);
      const padded = `Intro\r\n${marker}text\r\nexample\r\n  ${marker}  `;
      assert.equal(pickXmlTag(`<body>${padded}</body>`, "body"), padded);
      assert.equal(pickXmlTag(`<body>${body}</body><body>duplicate</body>`, "body"), "");
      assert.equal(pickXmlTag(`<body><body>${body}</body></body>`, "body"), "");
      assert.equal(pickXmlTag(`<body>Intro\n${marker}text\nexample</body>`, "body"), "");
    }
  });

  it("does not mistake shorter or annotated fence-like code lines for the outer close", () => {
    const body = "Intro\n````html\n```</body>\n````not-a-close </body>\nThe example continues.\n````";
    assert.equal(pickXmlTag(`<body>${body}</body>`, "body"), body);
    for (const marker of ["```", "~~~"]) {
      const literal = `Intro\n${marker}html\n${marker}</body>\nThe example continues.\n${marker}`;
      assert.equal(pickXmlTag(`<body>${literal}\n</body>`, "body"), literal);
    }
  });

  it("rejects competing adjacent closes instead of truncating at the earlier candidate", () => {
    for (const marker of ["~~~", "```", "~~~~", "````"]) {
      const prefix = `<body>Intro\n${marker}html\n${marker}</body>\nKeep this text.\n`;
      for (const ending of [
        `${marker}</body>`,
        `  ${marker}${marker[0]}  </BODY>`,
        `${marker}</body>\nKeep this too.\n${marker}</body>`,
      ]) {
        assert.equal(pickXmlTag(`${prefix}${ending}`, "body"), "", `${marker}: ${ending}`);
      }
    }
  });

  it("preserves repeated adjacent-close literals when a standalone fence resolves the body", () => {
    for (const marker of ["~~~", "```"]) {
      const body = `Intro\n${marker}html\n${marker}</body>\nKeep this text.\n${marker}</body>\nKeep this too.\n${marker}`;
      assert.equal(pickXmlTag(`<body>${body}\n</body>`, "body"), body);
    }
  });

  it("unwraps a complete long XML fence containing shorter Markdown fences", () => {
    const body = "```html\n</body>\n```\n\nAfter.";
    assert.equal(pickXmlTag(`~~~~xml\n<body>\n${body}\n</body>\n~~~~`, "body"), body);
  });

  it("rejects ambiguous, unterminated, or code-only wrappers", () => {
    for (const text of [
      "<body>first</body><body>second</body>",
      "<body>outer<body>inner</body></body>",
      "<body>unfinished",
      "<body>value</body><body",
      "<body>value</body><body unfinished",
      "</body><body>value</body>",
      "<body>value</body></body>",
      "<body>```html\n</body>",
      "```html\n<body>example</body>\n```",
      "```xml\n<body>unfinished outer fence</body>",
    ]) assert.equal(pickXmlTag(text, "body"), "", text);
  });

  it("collects only text blocks without changing split tags or code bytes", () => {
    const message = { content: [
      { type: "thinking", text: "not output" },
      { type: "text", text: "<bo" },
      { type: "text", text: "dy>~~~html\n</body>\n~~~\nAfter.</body>" },
    ] };
    assert.equal(pickXmlTag(collectModelText(message), "body"), "~~~html\n</body>\n~~~\nAfter.");
    assert.throws(() => collectModelText({ ...message, stop_reason: "max_tokens" }), /max_tokens/);
    assert.throws(() => collectModelText({ content: [{ type: "text" }] }), /invalid model text/);
    assert.throws(() => collectModelText({ content: [{ type: "thinking" }] }), /missing text/);
  });
});
