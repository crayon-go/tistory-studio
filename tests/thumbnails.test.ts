import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import sharp from "sharp";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ThumbnailSection } from "../src/components/ThumbnailGallery";
import { SLOT_DEFAULTS } from "../src/lib/thumbnails-types";
import {
  buildPrompt,
  buildVisualBrief,
  chooseThumbnailConcept,
  generateAllThumbnailsStreaming,
  generateOneSlot,
  isThumbnailSlotAvailable,
  optimizeThumbnailImage,
  UNAVAILABLE_THUMBNAIL_MESSAGE,
  summarizeBodyForThumbnail,
} from "../src/lib/thumbnails";

const draft = {
  title: "터미널 연결 오류 해결",
  keyword: "연결 오류",
  category: "개발",
  bodyFull: [
    "터미널 연결이 끊길 때 원인을 구분하고 안전하게 다시 점검합니다.",
    "## 케이블 점검",
    "물리 케이블과 커넥터 접촉 상태를 확인합니다.",
    "```md", "## 가짜 코드 제목", "코드 안의 가짜 신호", "```",
    "## 준비 조건", "관리자와 작업 시간을 협의합니다.",
    "## 인증 방식 비교", "공개 키와 비밀번호 인증의 관리 조건을 비교합니다.",
    "### 내부 소제목", "소제목은 별도 삽화 위치가 아닙니다.",
    "## 재연결 방법", "세션을 닫고 다시 연결합니다.",
    "## 로그 보관 절차", "재현 로그를 보관하고 지원 담당자에게 전달합니다.",
    "## 함께 보면 좋은 글", "[무관한 링크](https://example.com)",
  ].join("\n\n"),
  evidence: ["외부 문서에서 가져온 참고 정보"],
};

describe("thumbnails", () => {
  it("chooses a problem-fix concept for error topics", () => {
    assert.equal(
      chooseThumbnailConcept({
        title: "Claude Code command not found 해결",
        keyword: "claude code 오류",
        category: "AI & LLM/Claude · Anthropic",
      }),
      "problem_fix"
    );
  });

  it("chooses cost and comparison concepts", () => {
    assert.equal(
      chooseThumbnailConcept({ title: "Claude API 가격 정리", keyword: "Claude API 가격", category: "AI" }),
      "cost"
    );
    assert.equal(
      chooseThumbnailConcept({ title: "Cursor vs Copilot 비교", keyword: "Cursor Copilot 차이", category: "AI" }),
      "comparison"
    );
  });

  it("summarizes body without code blocks and tables", () => {
    const summary = summarizeBodyForThumbnail([
      "## 제목",
      "본문 설명입니다.",
      "```bash",
      "npm install secret-package",
      "```",
      "| A | B |",
      "|---|---|",
      "- [ ] 체크",
    ].join("\n"));

    assert.ok(summary.includes("본문 설명입니다"));
    assert.ok(!summary.includes("npm install"));
    assert.ok(!summary.includes("|"));
  });

  it("builds a reader-problem prompt without dumping or claiming to verify the full body", () => {
    const longBody = "본문 ".repeat(1000);
    const prompt = buildPrompt({
      title: "VS Code tab 안됨 해결",
      keyword: "vscode tab 안됨",
      category: "개발 & 기술/개발 환경",
      bodyFull: longBody,
    });

    assert.ok(prompt.includes("검색 결과/티스토리 카드"));
    assert.ok(prompt.includes("문제 해결형"));
    assert.ok(prompt.includes("텍스트를 전혀 생성하지 마세요"));
    assert.ok(prompt.includes("숫자·가격·날짜·코드"));
    assert.ok(!prompt.includes("검증된 시각 브리프"));
    assert.ok(prompt.includes("글 발췌 (외부 검증 아님)"));
    assert.doesNotMatch(prompt, /VS Code|vscode/);
    assert.ok(prompt.length < longBody.length);
  });

  it("scopes signals and alt to the first, middle and last real sections", () => {
    const expected = [
      ["body1", "케이블 점검", "커넥터"],
      ["body2", "인증 방식 비교", "공개 키"],
      ["outro", "로그 보관 절차", "재현 로그"],
    ] as const;
    for (const [key, title, signal] of expected) {
      const brief = buildVisualBrief(draft, key);
      assert.equal(brief.subject, title);
      assert.ok(brief.readerPromise.includes(signal));
      assert.ok(brief.altText.includes(title));
      assert.doesNotMatch(brief.altText, /검증|완료|좌우|순서대로/);
      const prompt = buildPrompt(draft, undefined, key);
      assert.ok(prompt.includes(signal));
      assert.doesNotMatch(prompt, /가짜 코드 제목|가짜 신호|무관한 링크|외부 문서/);
      for (const [, otherTitle, otherSignal] of expected) {
        if (otherTitle !== title) assert.ok(!prompt.includes(otherSignal));
      }
    }
    assert.match(buildPrompt(draft, undefined, "body2"), /비교형.*판단 기준/);
    assert.match(buildPrompt(draft, undefined, "outro"), /절차형/);
    const neutralHeading = { ...draft, bodyFull: draft.bodyFull.replace("## 인증 방식 비교", "## 선택 기준") };
    assert.match(buildPrompt(neutralHeading, undefined, "body2"), /비교형/);
  });

  it("uses the reader problem, separates provenance and keeps one article palette", () => {
    const main = buildVisualBrief(draft);
    assert.match(main.readerPromise, /터미널 연결이 끊길/);
    assert.ok(main.visualEvidence.some((value) => value.includes("글 발췌 (외부 검증 아님)")));
    assert.ok(main.visualEvidence.some((value) => value.includes("참고 근거 (이 단계에서 출처 재검증 안 함)")));
    const prompts = (["main", "body1", "body2", "outro"] as const).map((key) => buildPrompt(draft, undefined, key));
    assert.equal(new Set(prompts.map((prompt) => prompt.split("\n").find((line) => line.includes("공통 팔레트")))).size, 1);
    for (const prompt of prompts) {
      assert.match(prompt, /실제 픽셀 확인 전/);
      assert.match(prompt, /3D 방패, 네온, 보라색 기본 테마, 상승 화살표 금지/);
      assert.match(prompt, /화면 캡처를 만들지 마세요/);
      assert.match(prompt, /측정값.*새로 만들어내지 마세요/);
    }
  });

  it("does not count code headings, subheadings, empty headings or related links as extra slots", async () => {
    const body = [
      "## 첫 섹션", "첫 내용", "### 내부 제목", "내부 내용",
      "~~~md", "## 가짜 제목", "가짜 내용", "~~~~",
      "## 빈 제목", "## 둘째 섹션", "둘째 내용",
      "## 함께 보면 좋은 글", "[다른 글](https://example.com)",
    ].join("\n\n");
    const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("Network forbidden"); });
    try {
      assert.equal(isThumbnailSlotAvailable(body, "main"), true);
      for (const key of ["body1", "body2", "outro"] as const) {
        assert.equal(isThumbnailSlotAvailable(body, key), false);
        const result = await generateOneSlot(key, { ...draft, bodyFull: body });
        assert.equal(result.status, "failed");
        assert.match(result.error!, /^해당 없음:/);
        assert.throws(() => buildVisualBrief({ ...draft, bodyFull: body }, key), /해당 없음/);
      }
      // Unavailable slots are settled before the representative image's network work.
      const stream = generateAllThumbnailsStreaming({ ...draft, bodyFull: body });
      for (let i = 0; i < 3; i++) {
        const result = await stream.next();
        assert.ok(!result.done);
        assert.match(result.value.error ?? "", /^해당 없음:/);
      }
      await stream.return(undefined);
      assert.equal(fetchMock.mock.callCount(), 0);
    } finally {
      fetchMock.mock.restore();
    }
    assert.doesNotMatch(summarizeBodyForThumbnail(body), /가짜 제목|가짜 내용/);
  });

  it("optimizes deterministically without cropping an existing edge brand mark", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><rect width="600" height="600" fill="#ffffff"/><rect x="570" y="570" width="30" height="30" fill="#111111"/></svg>');
    const first = await optimizeThumbnailImage(svg);
    assert.deepEqual(first, await optimizeThumbnailImage(svg));
    const metadata = await sharp(first).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.width, 1536);
    assert.equal(metadata.height, 1024);
    const pixel = await sharp(first).extract({ left: 1250, top: 1000, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(pixel[0] < 40 && pixel[1] < 40 && pixel[2] < 40, "bottom-right brand mark survives contain resize");
  });

  it("renders unavailable and ungenerated slots as terminal neutral states, not spinners", () => {
    const html = renderToStaticMarkup(createElement(ThumbnailSection, {
      bodyMarkdown: "Short article.",
      slots: SLOT_DEFAULTS.map(({ key }) => ({
        key, status: "failed" as const, error: key === "main" ? "아직 생성하지 않았습니다." : UNAVAILABLE_THUMBNAIL_MESSAGE,
      })),
      loading: false, error: null, onGenerate() {}, onDownload() {}, onZoom() {}, onRegenerateSlot() {},
    }));
    assert.match(html, /해당 없음/);
    assert.match(html, /미생성/);
    assert.doesNotMatch(html, /animate-spin|생성 실패|재시도/);
    const legacy = renderToStaticMarkup(createElement(ThumbnailSection, {
      bodyMarkdown: draft.bodyFull,
      slots: [], loading: false, error: null, onGenerate() {}, onDownload() {}, onZoom() {},
    }));
    assert.match(legacy, /미생성/);
    assert.doesNotMatch(legacy, /animate-spin/);
  });
});
