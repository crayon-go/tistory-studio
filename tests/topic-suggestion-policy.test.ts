import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CATEGORY_OPTIONS } from "../src/lib/categories";
import { findOwnedQuery, ownedQueriesFromGsc, semanticTopicIdentity } from "../src/lib/topic-dedupe";
import {
  buildCategoryAllocation,
  isTopicExpired,
  isYmyTopic,
  opportunityId,
  repairTopicSuggestions,
  topicFreshnessPenalty,
  type TopicSuggestionContract,
} from "../src/lib/topic-suggestion-policy";
import type { TopicOpportunity } from "../src/lib/topic-strategy";

const opportunity: TopicOpportunity = {
  seed: "Claude Code 사용법",
  type: "longtail_problem",
  score: 70,
  reason: "test",
  signals: ["official"],
};

function suggestion(overrides: Partial<TopicSuggestionContract> = {}): TopicSuggestionContract {
  return {
    title: "Claude Code 시작 전 확인할 기본 설정 방법",
    keyword: "Claude Code 사용법",
    category: CATEGORY_OPTIONS[0],
    difficulty: 1,
    rationale: "공식 신호",
    opportunityId: opportunityId(opportunity),
    novelReason: null,
    readerProblem: "비개발자가 처음 설정할 순서를 알고 싶다",
    searchIntent: "howto",
    whyNow: "현재 공식 설치 흐름을 반영한다",
    freshnessClass: "evergreen",
    expiresAt: null,
    evidenceRequired: "공식 설치 문서",
    ...overrides,
  };
}

describe("topic suggestion policy", () => {
  it("does not treat 요약 도구 추천 as medication advice", () => {
    for (const title of ["요약 도구 추천", "AI 회의록 요약 도구 추천", "계약 요약 도구 추천"]) {
      assert.equal(isYmyTopic(title), false, title);
    }
    for (const title of ["약 추천", "약을 추천하는 AI", "의약품 추천", "혈압 치료 방법 추천", "복용 중인 약 해석"]) {
      assert.equal(isYmyTopic(title), true, title);
    }
  });
  it("allocates a full batch toward non-developer categories while preserving total", () => {
    const allocation = buildCategoryAllocation(null, 3);
    assert.equal([...allocation.values()].reduce((sum, count) => sum + count, 0), CATEGORY_OPTIONS.length * 3);
    assert.ok((allocation.get("AI & LLM/AI 활용 사례") ?? 0) > (allocation.get("개발 & 기술/로보틱스") ?? 0));
    assert.deepEqual(buildCategoryAllocation(CATEGORY_OPTIONS[5], 4), new Map([[CATEGORY_OPTIONS[5], 4]]));
  });

  it("rejects unknown provenance and caps novel suggestions at 20 percent", () => {
    const targets = new Map([[CATEGORY_OPTIONS[0], 5]]);
    const candidates = [
      suggestion({ title: "Claude Code 기본 설정을 처음부터 확인하는 방법", keyword: "Claude Code 기본 설정" }),
      suggestion({ title: "Claude Code 문서 요약 기능을 안전하게 쓰는 방법", keyword: "Claude Code 문서 요약" }),
      suggestion({ title: "Claude Code 프로젝트 지침을 관리하는 쉬운 방법", keyword: "Claude Code 프로젝트 지침" }),
      suggestion({ title: "Claude Code 대화 기록을 정리하고 찾는 방법", keyword: "Claude Code 대화 기록" }),
      suggestion({ title: "Claude Code 새 기능을 비개발자가 확인하는 순서", keyword: "Claude Code 새 기능", opportunityId: "novel", novelReason: "새 사용자 작업" }),
      suggestion({ title: "Claude Code 두 번째 신규 아이디어를 적용하는 방법", keyword: "Claude Code 신규 아이디어", opportunityId: "novel", novelReason: "또 다른 작업" }),
      suggestion({ title: "Claude Code 출처가 불명확한 기능을 쓰는 방법", keyword: "Claude Code 불명확 기능", opportunityId: "opp_unknown" }),
    ];
    const result = repairTopicSuggestions({ suggestions: candidates, opportunities: [opportunity], categoryTargets: targets, existing: [] });
    assert.equal(result.items.length, 5);
    assert.equal(result.items.filter((item) => item.opportunityId === "novel").length, 1);
  });

  // 우리 글이 이미 상위에 있는 검색어로 새 글을 쓰면 순위를 나눠 먹는다(2026-10 /488 ↔ /628).
  it("drops suggestions whose keyword is already owned by a top-10 page", () => {
    const owned = ownedQueriesFromGsc([
      { query: "제 쪽 오류로 인해 이미지를 생성하지 못했습니다.", page: "https://example.tistory.com/m/488", impressions: 674, position: 1.6 },
      { query: "제 쪽 오류로 인해 이미지를 생성하지 못했습니다.", page: "https://example.tistory.com/379", impressions: 459, position: 5.2 },
      { query: "chatgpt 요금제", page: "https://example.tistory.com/337#plus", impressions: 1360, position: 8.7 },
      // 10위 밖이거나 노출이 적으면 아직 잡고 있는 검색어가 아니다.
      { query: "claude code 한글 깨짐", page: "https://example.tistory.com/376", impressions: 87, position: 14.2 },
      { query: "gemini 영상 생성", page: "https://example.tistory.com/500", impressions: 12, position: 3 },
    ]);
    assert.deepEqual(owned.map((item) => [item.query, item.page]), [
      ["chatgpt 요금제", "https://example.tistory.com/337"],
      ["제 쪽 오류로 인해 이미지를 생성하지 못했습니다.", "https://example.tistory.com/488"],
    ]);
    assert.equal(findOwnedQuery({ title: "x", keyword: "제 쪽 오류로 인해 이미지를 생성하지 못했습니다" }, owned)?.page, "https://example.tistory.com/488");
    assert.equal(findOwnedQuery({ title: "ChatGPT 요금제 비교: 내 사용량이면 어느 쪽인가", keyword: null }, owned)?.query, "chatgpt 요금제");
    assert.equal(findOwnedQuery({ title: "x", keyword: "chatgpt 요금제 비교 2026" }, owned)?.query, "chatgpt 요금제");
    // 의도를 바꾸는 꼬리가 붙으면 다른 검색어다.
    assert.equal(findOwnedQuery({ title: "x", keyword: "chatgpt 요금제 환불" }, owned), null);
    assert.equal(findOwnedQuery({ title: "x", keyword: "claude code 한글 깨짐" }, owned), null);

    const targets = new Map([[CATEGORY_OPTIONS[0], 1]]);
    const result = repairTopicSuggestions({
      suggestions: [
        suggestion({ title: "\"제 쪽 오류로 인해 이미지를 생성하지 못했습니다\" 점검 순서", keyword: "제 쪽 오류로 인해 이미지를 생성하지 못했습니다" }),
        suggestion({ title: "Claude Code 한글이 깨질 때 터미널에서 볼 설정", keyword: "claude code 한글 깨짐" }),
      ],
      opportunities: [opportunity],
      categoryTargets: targets,
      existing: [],
      ownedQueries: owned,
    });
    assert.deepEqual(result.items.map((item) => item.keyword), ["claude code 한글 깨짐"]);
  });

  // 과거 검색 성과 확장형이 배치를 채우면 옛 주제의 인접 글만 반복된다(2026-09-25).
  it("caps GSC-only suggestions at 20 percent of the batch", () => {
    const gscOpportunity: TopicOpportunity = { seed: "옛 도구 사용법", type: "gsc_expand", score: 50, reason: "test", signals: ["gsc"] };
    const trendOpportunity: TopicOpportunity = { seed: "새 AI 기능", type: "trend_fast", score: 60, reason: "test", signals: ["news"] };
    const gscId = opportunityId(gscOpportunity);
    const trendId = opportunityId(trendOpportunity);
    const targets = new Map([[CATEGORY_OPTIONS[0], 5]]);
    const candidates = [
      suggestion({ title: "Cursor 자동완성 느릴 때 먼저 확인할 설정", keyword: "Cursor 자동완성", opportunityId: gscId }),
      suggestion({ title: "Midjourney 이미지 비율, 원하는 크기로 바꾸는 법", keyword: "Midjourney 비율", opportunityId: gscId }),
      suggestion({ title: "Copilot 제안이 안 뜰 때 볼 설정은 어디인가", keyword: "Copilot 제안", opportunityId: gscId }),
      suggestion({ title: "Gemini 영상 생성 무료로 어디까지 되나", keyword: "Gemini 영상 생성", opportunityId: trendId }),
      suggestion({ title: "ChatGPT 광고 도입 후 무료 사용자가 알아둘 점", keyword: "ChatGPT 광고", opportunityId: trendId }),
      suggestion({ title: "NotebookLM 새 기능: 먼저 켜볼 설정 두 곳", keyword: "NotebookLM 새 기능", opportunityId: trendId }),
      suggestion({ title: "Perplexity 브라우저 설치 후 처음 할 일", keyword: "Perplexity 브라우저", opportunityId: trendId }),
      suggestion({ title: "DeepSeek 앱 쓰기 전 개인정보 설정 확인하기", keyword: "DeepSeek 개인정보", opportunityId: trendId }),
    ];
    const result = repairTopicSuggestions({
      suggestions: candidates,
      opportunities: [gscOpportunity, trendOpportunity],
      categoryTargets: targets,
      existing: [],
    });
    assert.equal(result.items.length, 5);
    assert.equal(result.items.filter((item) => item.opportunityId === gscId).length, 1);
  });

  it("blocks personalized YMYL topics but allows general privacy explainers", () => {
    assert.equal(isYmyTopic("AI로 건강검진 간수치 해석하고 치료 추천"), true);
    assert.equal(isYmyTopic("AI로 종목 추천받아 매수하는 방법"), true);
    assert.equal(isYmyTopic("ChatGPT 개인정보 보관 정책과 안전 설정 설명"), false);
    assert.throws(() => repairTopicSuggestions({
      suggestions: [suggestion({
        title: "ChatGPT로 건강검진 간수치 해석하고 치료 추천받기",
        readerProblem: "내 검사 결과를 진단하고 치료법을 고르고 싶다",
      })],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 1]]),
      existing: [],
    }), /계약 불충족/);
  });

  it("rejects expired non-evergreen topics and detects expiry deterministically", () => {
    const now = new Date("2026-07-12T00:00:00.000Z");
    assert.equal(isTopicExpired("2026-07-11T00:00:00.000Z", now), true);
    assert.equal(topicFreshnessPenalty("2026-07-13T00:00:00.000Z", now.getTime()), -20);
    assert.equal(topicFreshnessPenalty("2026-07-20T00:00:00.000Z", now.getTime()), 0);
    assert.throws(() => repairTopicSuggestions({
      suggestions: [suggestion({ freshnessClass: "event", expiresAt: "2026-07-11T00:00:00.000Z" })],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 1]]),
      existing: [],
      now,
    }), /계약 불충족/);
  });

  it("enforces dash and repeated numeric title caps", () => {
    const targets = new Map([[CATEGORY_OPTIONS[0], 5]]);
    const candidates = [
      suggestion({ title: "Claude Code 설정 — 처음 확인할 5가지 항목", keyword: "Claude Code 설정 항목" }),
      suggestion({ title: "Claude Code 문서 — 처음 확인할 5가지 기준", keyword: "Claude Code 문서 기준" }),
      suggestion({ title: "Claude Code 권한 — 처음 확인할 5가지 순서", keyword: "Claude Code 권한 순서" }),
      suggestion({ title: "Claude Code 기본 설정을 차근차근 확인하는 방법", keyword: "Claude Code 기본 설정" }),
      suggestion({ title: "Claude Code 문서를 안전하게 요약하고 정리하는 방법", keyword: "Claude Code 문서 요약" }),
      suggestion({ title: "Claude Code 프로젝트 지침을 쉽게 관리하는 방법", keyword: "Claude Code 프로젝트 지침" }),
      suggestion({ title: "Claude Code 대화 기록을 다시 찾고 정리하는 방법", keyword: "Claude Code 대화 기록" }),
      suggestion({ title: "Claude Code 업데이트를 확인하고 적용하는 순서", keyword: "Claude Code 업데이트" }),
    ];
    const result = repairTopicSuggestions({ suggestions: candidates, opportunities: [opportunity], categoryTargets: targets, existing: [] });
    assert.ok(result.items.filter((item) => /[—–]/.test(item.title)).length <= 1);
    assert.ok(result.items.filter((item) => item.title.includes("5가지")).length <= 1);
  });

  // 실측: 최근 60건 중 콜론형 60% + 쉼표형 35%. 원인의 절반은 코드였다 — 옛
  // rewriteDashTitle이 대시 초과분을 전부 콜론으로 바꿔 편중을 스스로 만들었다.
  it("spreads title forms instead of funneling everything into the colon form", () => {
    const targets = new Map([[CATEGORY_OPTIONS[0], 5]]);
    const candidates = [
      suggestion({ title: "Claude Code 설정 — 처음 확인할 항목 정리", keyword: "Claude Code 설정 항목" }),
      suggestion({ title: "Claude Code 문서 — 요약하고 정리하는 순서", keyword: "Claude Code 문서 순서" }),
      suggestion({ title: "Claude Code 권한 — 막힐 때 점검할 지점", keyword: "Claude Code 권한 지점" }),
      suggestion({ title: "Claude Code 지침 — 프로젝트별로 나누는 기준", keyword: "Claude Code 지침 기준" }),
      suggestion({ title: "Claude Code 기록 — 다시 찾을 때 볼 위치", keyword: "Claude Code 기록 위치" }),
    ];
    const result = repairTopicSuggestions({
      suggestions: candidates,
      opportunities: [opportunity],
      categoryTargets: targets,
      existing: [],
    });
    assert.equal(result.items.length, 5);
    const colon = result.items.filter((item) => !/[—–]/.test(item.title) && item.title.includes(":"));
    // 옛 동작은 대시 초과분 전부를 콜론으로 바꿔 4건이 콜론형이 됐다.
    assert.ok(colon.length <= 2, `콜론형 ${colon.length}건 — 한 형태가 편중됨`);
    const forms = new Set(
      result.items.map((item) => (/[—–]/.test(item.title) ? "dash" : item.title.includes(":") ? "colon" : "comma"))
    );
    assert.ok(forms.size >= 2, "제목 형태가 최소 2종 이상 섞여야 함");
  });

  // 실측: 한 글의 하루 스파이크가 8주 클릭의 40%를 차지해, 그 글이 식자 유입 전체가
  // 떨어지는 것처럼 보였다. 한 도구에 배치가 몰리면 서로 검색결과를 잡아먹고
  // 그 주제가 무너질 때 블로그 전체가 흔들린다.
  it("caps how much of a multi-category batch one tool can take", () => {
    const targets = new Map([
      [CATEGORY_OPTIONS[0], 3],
      [CATEGORY_OPTIONS[3], 3],
    ]);
    const candidates = [
      suggestion({ title: "Claude Code 설치 — 맥에서 막힐 때 점검 순서", keyword: "Claude Code 설치" }),
      suggestion({ title: "Claude Code 권한 오류: 먼저 볼 설정 두 곳", keyword: "Claude Code 권한 오류" }),
      suggestion({ title: "Claude Code 대화 기록, 다시 찾는 위치는 어디인가", keyword: "Claude Code 대화 기록" }),
      // 아래 둘은 같은 도구 편중이라 entity_cap에 걸려야 한다.
      suggestion({ title: "Claude Code 요약 기능, 어디까지 무료로 되나", keyword: "Claude Code 요약", category: CATEGORY_OPTIONS[3] }),
      suggestion({ title: "Claude Code 업데이트 확인하고 적용하는 순서", keyword: "Claude Code 업데이트", category: CATEGORY_OPTIONS[3] }),
      suggestion({ title: "Cursor 자동완성 느릴 때 먼저 확인할 설정", keyword: "Cursor 자동완성", category: CATEGORY_OPTIONS[3] }),
      suggestion({ title: "Gemini 이미지 업로드: 실패할 때 볼 제한", keyword: "Gemini 이미지 업로드", category: CATEGORY_OPTIONS[3] }),
      suggestion({ title: "NotebookLM 요약 결과, 출처 확인하는 위치", keyword: "NotebookLM 요약 출처", category: CATEGORY_OPTIONS[3] }),
    ];
    const result = repairTopicSuggestions({
      suggestions: candidates,
      opportunities: [opportunity],
      categoryTargets: targets,
      existing: [],
    });
    assert.equal(result.items.length, 6);
    const claude = result.items.filter((item) => /claude code/i.test(item.title));
    assert.ok(claude.length <= 3, `Claude Code ${claude.length}건 — 한 도구가 배치의 35%를 넘었음`);
    const entities = new Set(result.items.map((item) => semanticTopicIdentity(item).entity));
    assert.ok(entities.size >= 3, `도구 ${entities.size}종 — 배치가 한두 주제에 몰렸음`);
  });

  // 실측 중위 CTR 최하위 유형이 전부 "…정리/총정리/가이드"로 끝났다(2.8%, n=30).
  // 같은 증상형인데 "Claude Code Permission denied 오류 해결법"은 15.0%,
  // "ChatGPT 로그인 안 될 때 원인별 해결법 총정리"는 3.0%였다 — 꼬리말이 갈랐다.
  it("strips filler tails like 총정리 while keeping the topic intact", () => {
    const result = repairTopicSuggestions({
      suggestions: [
        suggestion({ title: "Claude Code 권한 오류 원인별 해결법 총정리", keyword: "Claude Code 권한 오류" }),
        suggestion({ title: "Claude Code 설치 후 첫 실행까지 단계 가이드", keyword: "Claude Code 설치" }),
      ],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 2]]),
      existing: [],
    });
    assert.equal(result.items.length, 2);
    for (const item of result.items) {
      assert.doesNotMatch(item.title, /(총정리|완전정리|가이드|알아보기)\s*$/, item.title);
    }
    assert.ok(result.items.some((item) => item.title.includes("권한 오류 원인별 해결법")));
  });

  // 잘라내면 18자 미만이 되는 제목은 원문을 지킨다 — 길이 검증에서 통째로 탈락하는 게 더 나쁘다.
  it("keeps a short title rather than trimming it below the length floor", () => {
    const result = repairTopicSuggestions({
      suggestions: [suggestion({ title: "Claude Code 단축키 가이드", keyword: "Claude Code 단축키" })],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 1]]),
      existing: [],
    });
    assert.equal(result.items[0].title, "Claude Code 단축키 가이드");
  });

  // 예전에는 39개 목표에 38개가 통과해도 배치 전체를 버렸다 — 통과한 38개와
  // 생성 비용이 같이 날아갔다. 지금은 받고 부족분을 보고한다.
  it("keeps a nearly complete batch instead of discarding everything", () => {
    const result = repairTopicSuggestions({
      suggestions: [
        suggestion({ title: "Claude Code 설치가 맥에서 멈출 때 볼 곳", keyword: "Claude Code 설치 멈춤" }),
        suggestion({ title: "Claude Code 권한 오류, 먼저 확인할 설정 두 곳", keyword: "Claude Code 권한 오류" }),
        suggestion({ title: "Claude Code 대화 기록은 어디에 저장되나", keyword: "Claude Code 대화 기록" }),
        suggestion({ title: "Claude Code 무료 사용량이 어디까지 되나", keyword: "Claude Code 무료 사용량" }),
      ],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 5]]),
      existing: [],
    });
    assert.equal(result.items.length, 4);
    assert.equal(result.shortfall, 1);
    assert.deepEqual(result.shortfallByCategory, [
      { category: CATEGORY_OPTIONS[0], target: 5, selected: 4, candidates: 4 },
    ]);
  });

  // 부족의 원인이 아닌 후보까지 세면 메시지가 오해를 만든다 — 1차에서 캡에 걸렸다가
  // 2차에서 채택된 후보, 그리고 목표를 채운 뒤 남은 여유분은 원인이 아니다.
  it("reports only candidates that stayed unused as the shortfall cause", () => {
    const result = repairTopicSuggestions({
      suggestions: [
        suggestion({ title: "Claude Code 설치가 맥에서 멈출 때 볼 곳", keyword: "Claude Code 설치 멈춤" }),
        suggestion({ title: "Cursor 자동완성이 느릴 때 확인할 설정", keyword: "Cursor 자동완성" }),
        // novel 캡(2개 목표 → 0개 허용)에 1차에서 걸리지만 2차에서 되살아난다.
        suggestion({
          title: "NotebookLM 요약 출처가 안 보일 때 볼 위치",
          keyword: "NotebookLM 요약 출처",
          opportunityId: "novel",
          novelReason: "후보 밖 신규 도구",
        }),
      ],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 2]]),
      existing: [],
    });
    assert.equal(result.items.length, 2);
    assert.equal(result.shortfall, 0);
    assert.equal(result.rejectionBreakdown, "");
  });

  // 절반 넘게 비면 데이터·프롬프트 문제다 — 부족 카테고리와 후보 수를 메시지에 담는다.
  it("fails with category-level accounting when the batch is mostly empty", () => {
    assert.throws(
      () => repairTopicSuggestions({
        suggestions: [suggestion({ title: "Claude Code 설치가 맥에서 멈출 때 볼 곳", keyword: "Claude Code 설치 멈춤" })],
        opportunities: [opportunity],
        categoryTargets: new Map([[CATEGORY_OPTIONS[0], 5]]),
        existing: [],
      }),
      (error: Error) => {
        assert.match(error.message, /계약 불충족: 5개 필요.*1개/);
        assert.match(error.message, /부족 카테고리:.*1\/5\(후보 1\)/);
        return true;
      }
    );
  });

  it("filters unsupported experiential title promises", () => {
    assert.throws(() => repairTopicSuggestions({
      suggestions: [suggestion({ title: "Claude Code 실측 테스트해봤습니다, 속도 비교 결과" })],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 1]]),
      existing: [],
    }), /계약 불충족/);
  });

  // 경험 창작이 금지라 "후기"는 본문이 지킬 수 없는 약속이다. 리뷰가 소재인 주제는 별개다.
  it("rejects experience-promising review titles but keeps reviews as a subject", () => {
    const run = (title: string) => repairTopicSuggestions({
      suggestions: [suggestion({ title })],
      opportunities: [opportunity],
      categoryTargets: new Map([[CATEGORY_OPTIONS[0], 1]]),
      existing: [],
    });
    assert.throws(() => run("Claude Code 한 달 사용 후기, 비개발자에게 맞을까"), /계약 불충족/);
    assert.throws(() => run("Claude Code 솔직 리뷰: 무료 플랜으로 되는 것"), /계약 불충족/);
    assert.equal(run("배달앱 악평 리뷰 답글, Claude에게 맡기는 순서").items.length, 1);
  });

  // 비중은 실측 성과를 따른다 — 성과 최하위 카테고리가 최대 비중이던 배분을 되돌리지 않게 고정한다.
  it("weights the batch toward categories that actually earn clicks", () => {
    const allocation = buildCategoryAllocation(null, 3);
    const get = (category: string) => allocation.get(category) ?? 0;
    assert.ok(get("AI & LLM/ChatGPT · OpenAI") > get("AI & LLM/AI 활용 사례"));
    assert.ok(get("개발 & 기술/개발 환경") > get("AI & LLM/AI 도구 리뷰"));
  });
});
