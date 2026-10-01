import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildTopicOpportunities,
  classifyOpportunity,
  deriveLongtailSeeds,
  formatPortfolioGuidance,
  isTechAiRelevant,
  applyCompetitionToOpportunities,
  applyCrossSourceSignals,
  applyPerformanceWeights,
  applySearchAdSignals,
} from "../src/lib/topic-strategy";

describe("topic-strategy", () => {
  it("classifies high-intent problem and money topics", () => {
    assert.equal(classifyOpportunity("Claude Code command not found 해결"), "longtail_problem");
    assert.equal(classifyOpportunity("ChatGPT API 가격 비교"), "comparison_money");
    assert.equal(classifyOpportunity("OpenAI 신기능 발표", "google"), "trend_fast");
  });

  it("prioritizes GSC queries with impressions and low CTR", () => {
    const opportunities = buildTopicOpportunities({
      existing: [{ title: "Claude Code 설치 가이드", keyword: "Claude Code", category: "AI" }],
      trends: [],
      gscQueries: [
        {
          query: "claude code npm 권한 오류",
          clicks: 1,
          impressions: 320,
          ctr: 1 / 320,
          position: 12.4,
        },
        {
          query: "일반 ai 뉴스",
          clicks: 8,
          impressions: 40,
          ctr: 0.2,
          position: 4.1,
        },
      ],
    });

    assert.equal(opportunities[0].seed, "claude code npm 권한 오류");
    assert.equal(opportunities[0].type, "gsc_expand");
    assert.ok(opportunities[0].score > opportunities[1].score);
  });

  it("merges duplicate seeds from multiple sources and keeps source signals", () => {
    const opportunities = buildTopicOpportunities({
      existing: [],
      trends: [{ source: "google", text: "Gemini 가격 비교", meta: "급상승" }],
      gscQueries: [
        {
          query: "Gemini 가격 비교",
          clicks: 0,
          impressions: 80,
          ctr: 0,
          position: 18,
        },
      ],
      includeDerived: false,
    });

    assert.equal(opportunities.length, 1);
    assert.ok(opportunities[0].signals.includes("google"));
    assert.ok(opportunities[0].signals.includes("gsc"));
    assert.ok(opportunities[0].score > 50);
  });

  it("boosts query-page mismatches as new article opportunities", () => {
    const opportunities = buildTopicOpportunities({
      existing: [{ title: "ChatGPT API 가격 정리", keyword: "ChatGPT API 가격", category: "AI" }],
      trends: [],
      gscQueries: [],
      gscQueryPages: [
        {
          query: "claude code npm 권한 오류",
          page: "https://example.tistory.com/chatgpt-api-price",
          clicks: 0,
          impressions: 120,
          ctr: 0,
          position: 14,
        },
      ],
      includeDerived: false,
    });

    assert.equal(opportunities.length, 1);
    assert.equal(opportunities[0].seed, "claude code npm 권한 오류");
    assert.equal(opportunities[0].type, "gsc_expand");
    assert.deepEqual(opportunities[0].signals, ["gsc:query-page"]);
    assert.ok(opportunities[0].reason.includes("정확 대응글 부족"));
  });

  it("exposes portfolio guidance for the suggestion prompt", () => {
    const lines = formatPortfolioGuidance();

    assert.equal(lines.length, 5);
    assert.ok(lines.some((line) => line.includes("GSC 확장형")));
    assert.ok(lines.some((line) => line.includes("롱테일 문제해결형")));
  });

  it("derives high-intent longtail seeds from broad source signals", () => {
    const seeds = deriveLongtailSeeds(["Claude Code"]);
    const names = seeds.map((seed) => seed.seed);

    assert.ok(names.includes("Claude Code command not found 해결"));
    assert.ok(names.includes("Claude Code npm 권한 오류"));
    assert.ok(names.includes("Claude Code Cursor 차이"));
    assert.ok(seeds.some((seed) => seed.type === "comparison_money"));
  });

  it("includes derived longtail opportunities by default", () => {
    const opportunities = buildTopicOpportunities({
      existing: [],
      trends: [{ source: "naver", text: "Claude Code", meta: "최근 검색량 30 (↑ 상승)" }],
      gscQueries: [],
    });

    assert.ok(opportunities.some((item) => item.seed === "Claude Code command not found 해결"));
    assert.ok(opportunities.some((item) => item.signals.includes("derived:longtail")));
  });

  it("adjusts opportunity scores with SERP competition", () => {
    const [easy, hard] = applyCompetitionToOpportunities(
      [
        { seed: "VS Code tab 안됨", type: "gsc_expand", score: 60, reason: "gsc", signals: ["gsc"] },
        { seed: "Claude API 가격", type: "comparison_money", score: 60, reason: "gsc", signals: ["gsc"] },
      ],
      [
        { keyword: "VS Code tab 안됨", score: 80, difficulty: "easy", reason: "blogs" },
        { keyword: "Claude API 가격", score: 30, difficulty: "hard", reason: "official" },
      ]
    );

    assert.ok(easy.score > 60);
    assert.ok(easy.signals.includes("serp:easy"));
    assert.ok(hard.score < 60);
    assert.ok(hard.signals.includes("serp:hard"));
  });

  it("filters non-tech legacy search demand from opportunities", () => {
    assert.equal(isTechAiRelevant("체르니 100 pdf"), false);
    assert.equal(isTechAiRelevant("vscode tab 안됨"), true);

    const opportunities = buildTopicOpportunities({
      existing: [],
      trends: [],
      gscQueries: [
        { query: "체르니 100 pdf", clicks: 12, impressions: 500, ctr: 0.024, position: 4 },
        { query: "vscode tab 안됨", clicks: 3, impressions: 94, ctr: 0.032, position: 5 },
      ],
      includeDerived: false,
    });

    assert.equal(opportunities.length, 1);
    assert.equal(opportunities[0].seed, "vscode tab 안됨");
  });

  it("adjusts opportunity scores with performance weights", () => {
    const [weighted] = applyPerformanceWeights(
      [{ seed: "VS Code tab 안됨", type: "gsc_expand", score: 70, reason: "base", signals: ["gsc", "serp:easy"] }],
      {
        type: { gsc_expand: 5 },
        signal: { gsc: 2 },
        competition: { easy: 3 },
        reasons: [],
        eligible: true,
        suppressionReason: null,
        eligiblePosts: 10,
        eligibleImpressions: 500,
        attributionCoverage: 1,
      }
    );

    assert.equal(weighted.score, 80);
    assert.ok(weighted.signals.includes("performance:weighted"));
  });

  it("adjusts opportunity scores with Naver Search Ad signals", () => {
    const [weighted] = applySearchAdSignals(
      [{ seed: "Claude API 가격", type: "comparison_money", score: 60, reason: "base", signals: [] }],
      [{ keyword: "Claude API 가격", monthlySearches: 1500, competition: "중간", bid: 1200 }]
    );

    assert.ok(weighted.score > 60);
    assert.ok(weighted.signals.includes("search-ad"));
  });

  it("prefers compacted exact matches and preserves original keyword mapping", () => {
    const opportunities = [{ seed: "Claude API 가격", type: "comparison_money" as const, score: 60, reason: "base", signals: [] }];
    const signals = [
      { keyword: "Claude API", monthlySearches: 9000, competition: "중간", bid: 2500 },
      { keyword: "claudeAPI가격", monthlySearches: 1500, competition: "중간", bid: 1200 },
    ];
    const original = structuredClone({ opportunities, signals });
    const [weighted] = applySearchAdSignals(opportunities, signals);
    assert.equal(weighted.score, 71);
    assert.equal(weighted.seed, "Claude API 가격");
    assert.deepEqual({ opportunities, signals }, original);
  });

  it("keeps C++, C# and dotted product names distinct in Search Ad matching", () => {
    for (const [seed, other] of [["C++ 가격", "C# 가격"], ["C# 가격", "C++가격"], ["Node.js 가격", "Nodejs 가격"]]) {
      const opportunity = { seed, type: "comparison_money" as const, score: 60, reason: "base", signals: [] };
      assert.equal(applySearchAdSignals([opportunity], [{ keyword: other, monthlySearches: 1500, competition: null, bid: 1200 }])[0].score, 60);
      assert.equal(applySearchAdSignals([opportunity], [{ keyword: seed.replace(/\s/g, ""), monthlySearches: 1500, competition: null, bid: 1200 }])[0].score, 71);
    }
  });

  it("applies an actual compacted keywordstool response using mocked fetch and a temporary cache", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tistory-topic-search-ad-"));
    const previous = { ...process.env };
    process.env.TISTORY_DATA_DIR = dir;
    process.env.NAVER_SEARCH_AD_API_KEY = "test-key";
    process.env.NAVER_SEARCH_AD_SECRET_KEY = "test-secret";
    process.env.NAVER_SEARCH_AD_CUSTOMER_ID = "test-customer";
    const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://api.searchad.naver.com");
      assert.equal(url.searchParams.get("hintKeywords"), "ClaudeAPI가격");
      return Response.json({ keywordList: [{ relKeyword: "ClaudeAPI가격", monthlyPcQcCnt: 500, monthlyMobileQcCnt: 1000, compIdx: "중간", bidAmt: "1200" }] });
    });
    const dbMod = await import("../src/lib/db");
    try {
      assert.equal(dbMod.dataDir(), dir);
      const { fetchNaverSearchAdKeywords } = await import("../src/lib/naver-search-ad");
      const keywords = ["Claude API 가격"];
      const response = await fetchNaverSearchAdKeywords(keywords, { force: true });
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(response.items[0].keyword, "ClaudeAPI가격");
      const [weighted] = applySearchAdSignals([{ seed: keywords[0], type: "comparison_money", score: 60, reason: "base", signals: [] }], response.items);
      assert.equal(weighted.score, 71);
      assert.equal(weighted.seed, keywords[0]);
      assert.deepEqual(keywords, ["Claude API 가격"]);
    } finally {
      dbMod.closeDb();
      for (const key of ["TISTORY_DATA_DIR", "NAVER_SEARCH_AD_API_KEY", "NAVER_SEARCH_AD_SECRET_KEY", "NAVER_SEARCH_AD_CUSTOMER_ID"]) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("boosts topics seen across multiple source families", () => {
    const [official, naver] = applyCrossSourceSignals([
      { seed: "OpenAI GPT-5 API update", type: "trend_fast", score: 50, reason: "official", signals: ["official"] },
      { seed: "ChatGPT API 가격", type: "comparison_money", score: 45, reason: "naver", signals: ["naver"] },
    ]);

    assert.ok(official.score > 50);
    assert.ok(naver.score > 45);
    assert.ok(official.signals.includes("cross-source"));
  });
  // 2026-09-25: 과거 GSC 노출이 큰 옛 도구(DeepFaceLab)의 파생 주제가 배치를 계속 채웠다.
  // 외부 트렌드가 GSC보다 앞서고, 파생 롱테일은 트렌드 근거에서만 나와야 한다.
  it("ranks fresh external trends above large legacy GSC demand", () => {
    const now = new Date("2026-09-25T09:00:00+09:00");
    const opportunities = buildTopicOpportunities({
      existing: [{ title: "DeepFaceLab 사용법", keyword: "DeepFaceLab", category: "AI" }],
      trends: [
        { source: "news", text: "앤트로픽, 클로드 오퍼스 5.5 공개", meta: "Thu, 25 Sep 2026 01:00:00 GMT · 테크매체" },
      ],
      gscQueries: [
        { query: "deepfacelab 사용법", clicks: 30, impressions: 4000, ctr: 0.0075, position: 9 },
      ],
      now,
    });

    const newsIndex = opportunities.findIndex((item) => item.signals.includes("news"));
    const gscIndex = opportunities.findIndex((item) => item.seed === "deepfacelab 사용법");
    assert.ok(newsIndex >= 0 && gscIndex >= 0);
    assert.ok(newsIndex < gscIndex, "외부 트렌드가 과거 GSC 수요보다 뒤에 있음");
    assert.equal(opportunities[newsIndex].type, "trend_fast");
    assert.ok(opportunities[gscIndex].score <= 50);
    assert.ok(
      !opportunities.some((item) => item.signals.includes("derived:longtail") && /deepface/i.test(item.seed)),
      "GSC 검색어에서 파생 롱테일이 생성됨"
    );
  });

  it("gives recent and widely covered headlines a bonus", () => {
    const now = new Date("2026-09-25T09:00:00+09:00");
    const fresh = "Thu, 25 Sep 2026 01:00:00 GMT · 매체A";
    const stale = "Mon, 01 Sep 2026 01:00:00 GMT · 매체B";
    const [recent] = buildTopicOpportunities({
      existing: [],
      trends: [{ source: "news", text: "퍼플렉시티 코멧 브라우저 공개", meta: fresh }],
      gscQueries: [],
      includeDerived: false,
      now,
    });
    const [old] = buildTopicOpportunities({
      existing: [],
      trends: [{ source: "news", text: "퍼플렉시티 코멧 브라우저 공개", meta: stale }],
      gscQueries: [],
      includeDerived: false,
      now,
    });
    assert.ok(recent.score > old.score, `recent ${recent.score} <= old ${old.score}`);
  });
});
