import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rankLinkCandidates, splitTags, stripRelatedPostsSection, topicPriority } from "../src/lib/content-analysis";

describe("content-analysis", () => {
  const source = (title: string, keyword: string | null = null, category = "AI", url = "https://example.tistory.com/1") => ({
    title, keyword, category, tistory_url: url,
  });

  it("requires specific topic overlap, not category or generic words", () => {
    for (const text of ["전혀 무관한 본문", "AI 도구 방법 정리 추천", "AI도구의 사용법과 가격 비교 2026"]) {
      assert.deepEqual(rankLinkCandidates(text, "AI", [source("Claude AI 도구 사용법 가격 비교 2026", "AI 도구")]), []);
    }
    assert.deepEqual(rankLinkCandidates("Gemini AI 추천 방법 정리", "AI", [source("Claude AI 추천 방법 정리")]), []);
    assert.deepEqual(rankLinkCandidates("Gemini 활용하기", "AI", [source("Claude 활용하기")]), []);
  });

  it("uses token boundaries and preserves product punctuation", () => {
    assert.deepEqual(rankLinkCandidates("rapid 개발 가이드", "AI", [source("API 안내", "API")]), []);
    assert.equal(rankLinkCandidates("API 설정", "other", [source("API 안내", "API")]).length, 1);
    assert.deepEqual(rankLinkCandidates("C++ 사용법", "AI", [source("C# 사용법", "C#")]), []);
    assert.deepEqual(rankLinkCandidates("C# 사용법", "AI", [source("C++ 사용법", "C++")]), []);
    assert.equal(rankLinkCandidates("C++ 설치", "AI", [source("C++ 입문")]).length, 1);
    assert.equal(rankLinkCandidates("맥북에서 터미널을 실행", "AI", [source("맥북 터미널 입문")]).length, 1);
  });

  it("matches bare product names and particle forms in both directions without replacing the original", () => {
    for (const [bare, inflected] of [
      ["제미나이", "제미나이를"], ["제미나이", "제미나이는"], ["제미나이", "제미나이에서"],
      ["Ollama", "Ollama를"], ["Ollama", "Ollama에서"], ["올라마", "올라마를"],
      ["카카오", "카카오가"], ["카카오", "카카오에서"], ["카카오", "카카오로"],
      ["맥북", "맥북으로"], ["터미널", "터미널로"],
    ]) {
      for (const [target, title] of [[bare, inflected], [inflected, bare], [bare, bare]]) {
        const ranked = rankLinkCandidates(target, "other", [source(title)]);
        assert.equal(ranked.length, 1, `${target} should match ${title}`);
        assert.ok(ranked[0].reason.includes(bare.toLowerCase()));
      }
    }
  });

  it("does not invent product matches by truncating names or shared standalone particles", () => {
    for (const [target, title] of [
      ["제미나이", "제미나"], ["올라마", "올라"], ["카카오", "카카"],
      ["Ollama에서", "Claude에서"], ["Ollama으로", "Gemini으로"],
    ]) {
      assert.deepEqual(rankLinkCandidates(target, "AI", [source(title)]), [], `${target} must not match ${title}`);
      assert.deepEqual(rankLinkCandidates(title, "AI", [source(target)]), []);
    }
  });

  it("does not qualify generic inflected words or category names as content overlap", () => {
    for (const generic of ["도구는", "방법을", "추천으로", "정리하는", "활용하기를", "안내가", "가이드로"]) {
      assert.deepEqual(rankLinkCandidates(`제미나이 ${generic}`, "AI", [source(`Ollama ${generic}`)]), [], generic);
      assert.deepEqual(rankLinkCandidates(generic, "AI", [source(generic)]), [], generic);
    }
    assert.deepEqual(rankLinkCandidates("Ollama 도구 추천", "제미나이", [source("제미나이 도구 추천", null, "제미나이")]), []);
  });

  it("keeps raw C++ and C# tokens strictly distinct, including attached particles", () => {
    for (const product of ["C++", "C#"]) {
      const other = product === "C++" ? "C#" : "C++";
      for (const suffix of ["", "를", "에서"]) {
        assert.equal(rankLinkCandidates(`${product}${suffix}`, "other", [source(product)]).length, 1);
        assert.deepEqual(rankLinkCandidates(`${product}${suffix}`, "AI", [source(`${other}${suffix}`)]), []);
        assert.deepEqual(rankLinkCandidates(`${product}${suffix}`, "AI", [source("C")]), []);
      }
    }
  });

  it("ranks substantive overlap before category and uses real titles as anchors", () => {
    const rows = [
      source("Claude 가이드", "Claude", "AI", "https://example.tistory.com/1"),
      source("Claude Docker 연결", "Claude Docker", "other", "https://example.tistory.com/2"),
      source("Claude 입문", null, "other", "https://example.tistory.com/3"),
    ];
    const ranked = rankLinkCandidates("Claude Docker", "AI", rows);
    assert.deepEqual(ranked.map((item) => item.url), [rows[1].tistory_url, rows[0].tistory_url, rows[2].tistory_url]);
    assert.equal(ranked[0].anchorText, rows[1].title);
  });

  it("rejects invalid URLs and deduplicates URL and normalized title before limiting", () => {
    const rows = [
      source("Claude guide", null, "AI", "javascript:alert(1)"),
      source("Claude guide", null, "AI", "https://example.tistory.com/1"),
      source("Claude other", null, "AI", "https://example.tistory.com/1/#fragment"),
      source(" CLAUDE   guide ", null, "AI", "https://example.tistory.com/2"),
      source("Claude notes", null, "AI", "https://example.tistory.com/3"),
      source("Claude credentials", null, "AI", "https://user:password@example.tistory.com/4"),
      source("Claude broken", null, "AI", "not a url"),
      { ...source("Claude missing"), tistory_url: null },
    ];
    assert.deepEqual(rankLinkCandidates("Claude", "AI", rows, 2).map((item) => item.url), [rows[1].tistory_url, rows[4].tistory_url]);
  });

  it("strips related sections only from ranking input, preserving following article sections", () => {
    const body = "## Docker\n\n본문\n\n## 함께 보면 좋은 글\n- [Claude](https://example.tistory.com/1)\n### 참고\n링크 설명\n\n## 결론\nDocker\n";
    const stripped = stripRelatedPostsSection(body);
    assert.doesNotMatch(stripped, /Claude|함께 보면|링크 설명/);
    assert.match(stripped, /## 결론\nDocker/);
    assert.match(body, /Claude/);
    assert.deepEqual(rankLinkCandidates(stripped, "AI", [source("Claude 안내")]), []);
    assert.equal(stripRelatedPostsSection("본문\n## 함께 보면 좋은 글\n- Claude"), "본문\n");
  });

  it("does not treat a year as generic priority merit", () => {
    const topic = { status: "queued" as const, difficulty: 1 as const, keyword: null, opportunity_type: null, opportunity_score: null, opportunity_signals: null, competition_difficulty: null };
    const baseline = topicPriority({ ...topic, title: "Docker 안내" });
    for (const year of [2025, 2026, new Date().getFullYear(), new Date().getFullYear() + 1]) {
      assert.equal(topicPriority({ ...topic, title: `Docker 안내 ${year}` }), baseline);
    }
  });

  it("preserves fenced related-heading examples with nested shorter or different fences", () => {
    for (const marker of ["`", "~"]) {
      for (const newline of ["\n", "\r\n"]) {
        const other = marker === "`" ? "~" : "`";
        const example = [
          "본문", `${marker.repeat(4)}markdown`, marker.repeat(3), other.repeat(5),
          "## 함께 보면 좋은 글", "예제 링크", `${marker.repeat(5)} not-a-closer`,
          "## 예제의 다음 섹션", `  ${marker.repeat(5)}  `, "",
        ].join(newline);
        const related = ["## 함께 보면 좋은 글", "실제 추천 링크", ""].join(newline);
        const conclusion = ["# 결론", "실제 본문", ""].join(newline);
        assert.equal(stripRelatedPostsSection(example), example);
        assert.equal(stripRelatedPostsSection(example + related + conclusion), example + conclusion);
      }
    }
  });

  it("ends removal at the next real top-level section, not a heading inside a fence", () => {
    for (const marker of ["```", "~~~"]) {
      const body = [
        "본문", "## 함께 보면 좋은 글 ##", "추천 링크", `${marker}markdown`,
        "## 가짜 다음 섹션", "제거할 예제", marker, "### 관련 글의 하위 설명", "제거할 설명",
        "## 결론", "유지할 본문", "## 함께 보면 좋은 글", "다른 추천 링크", "# 부록", "유지할 부록", "",
      ].join("\n");
      assert.equal(stripRelatedPostsSection(body), "본문\n## 결론\n유지할 본문\n# 부록\n유지할 부록\n");
    }
  });

  it("preserves unclosed fenced examples through EOF and does not end removal at their headings", () => {
    for (const marker of ["````", "~~~~"]) {
      const example = `${marker}markdown\n## 함께 보면 좋은 글\n예제\n${marker.slice(1)}\n## 결론\n펜스 안의 본문`;
      assert.equal(stripRelatedPostsSection(example), example);
      assert.equal(stripRelatedPostsSection(`본문\n## 함께 보면 좋은 글\n${example}`), "본문\n");
    }
  });

  it("trims comma-separated tags", () => {
    assert.deepEqual(splitTags("Claude, AI도구,  , Anthropic "), [
      "Claude",
      "AI도구",
      "Anthropic",
    ]);
  });

  it("uses opportunity score and SERP ease for queued topic priority", () => {
    const base = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "AI 뉴스",
      title: "AI 뉴스 정리",
      opportunity_type: null,
      opportunity_score: null,
      opportunity_signals: null,
      competition_difficulty: null,
    });
    const strategic = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "vscode tab 안됨",
      title: "VS Code tab 안됨 해결",
      opportunity_type: "gsc_expand",
      opportunity_score: 91,
      opportunity_signals: JSON.stringify(["gsc:query-page", "serp:easy"]),
      competition_difficulty: "easy",
    });

    assert.ok(strategic > base);
  });

  it("keeps review topics ahead of queued strategic candidates", () => {
    const review = topicPriority({
      status: "review",
      difficulty: 2,
      keyword: null,
      title: "검수 대기 글",
      opportunity_type: null,
      opportunity_score: null,
      opportunity_signals: null,
      competition_difficulty: null,
    });
    const queued = topicPriority({
      status: "queued",
      difficulty: 1,
      keyword: "vscode tab 안됨",
      title: "VS Code tab 안됨 해결",
      opportunity_type: "gsc_expand",
      opportunity_score: 100,
      opportunity_signals: JSON.stringify(["gsc:query-page", "serp:easy", "derived:longtail"]),
      competition_difficulty: "easy",
    });

    assert.ok(review > queued);
  });
});
