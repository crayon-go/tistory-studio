import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DRAFT_SYSTEM_PROMPT } from "../src/lib/anthropic";
import { CONTENT_POLICY, CONTENT_POLICY_VERSION, composePublishMarkdown } from "../src/lib/content-policy";
import { buildUserPrompt, formatCompetitorContext } from "../src/lib/draft-worker";

describe("versioned content policy", () => {
  it("shares the policy version and evidence vocabulary with generation prompts", () => {
    assert.match(DRAFT_SYSTEM_PROMPT, new RegExp(CONTENT_POLICY_VERSION));
    assert.match(DRAFT_SYSTEM_PROMPT, /AUTHOR_EVIDENCE/);
    assert.match(DRAFT_SYSTEM_PROMPT, /OFFICIAL_SOURCE/);
    assert.doesNotMatch(DRAFT_SYSTEM_PROMPT, /디테일을 최소 2~3곳/);
    const user = buildUserPrompt(
      { id: 1, title: "테스트", keyword: "테스트", category: "AI", difficulty: 1, status: "drafting" },
      ["<EVIDENCE_BUNDLE></EVIDENCE_BUNDLE>"]
    );
    assert.match(user, new RegExp(CONTENT_POLICY_VERSION));
    assert.match(user, /EVIDENCE_BUNDLE/);
  });

  it("shows top competitor results as non-evidence context, excluding our own blog", () => {
    process.env.TISTORY_BLOG_URL = "https://example.tistory.com";
    const lines = formatCompetitorContext([
      { title: "<b>ChatGPT</b> 이미지 생성 오류 &quot;해결&quot;", link: "https://other.example/post", description: "원인 <b>세 가지</b>를 정리" },
      { title: "우리 글", link: "https://example.tistory.com/488", description: "제외돼야 함" },
      { title: "깨진 링크", link: "not a url" },
    ]);
    assert.match(lines[0], /사실 근거가 아니며/);
    assert.deepEqual(lines.slice(1, -1), ['- ChatGPT 이미지 생성 오류 "해결" — 원인 세 가지를 정리']);
    assert.match(lines.at(-1)!, /EVIDENCE_BUNDLE에 없으면 쓰지 마세요/);
    assert.deepEqual(formatCompetitorContext([]), []);

    const user = buildUserPrompt(
      { id: 1, title: "테스트", keyword: "테스트", category: "AI", difficulty: 1, status: "drafting" },
      [], [], lines
    );
    assert.match(user, /COMPETITOR_SERP/);
  });

  it("uses only realistic policy-length meta as the final lead", () => {
    const body = "본문 리드입니다. 독자가 해결할 문제를 설명합니다.";
    const short = composePublishMarkdown(body, "짧은 메타 설명입니다.");
    assert.equal(short.metaUsed, false);
    assert.equal(short.markdown, body);

    const valid = "테스트 키워드의 문제를 설명하고 안전한 확인 순서와 선택 기준을 안내합니다. 근거가 필요한 수치는 공식 자료에서 확인하도록 범위를 분명히 제시합니다.";
    assert.ok(valid.length >= CONTENT_POLICY.meta.publishMinChars);
    const composed = composePublishMarkdown(body, valid);
    assert.equal(composed.metaUsed, true);
    assert.ok(composed.markdown.startsWith(valid));
  });

  // 메타를 붙이면 리드가 같은 답을 두 번 말하던 글들 (2026-10 점검: 발행 글 46편).
  it("does not prepend a meta description that the body lead already restates", () => {
    const meta = "맥 터미널에서 zsh: command not found: npm 메시지가 나오면 Node.js가 설치되지 않았거나 PATH에 등록되지 않은 상태입니다. 설치 여부부터 확인하세요.";
    const restating = "맥 터미널에 `zsh: command not found: npm`이 떴다면 **Node.js가 설치되지 않았거나 PATH에 등록되지 않은 상태**입니다. 설치 여부부터 확인합니다.\n\n## 설치 여부 확인";
    const composed = composePublishMarkdown(restating, meta);
    assert.equal(composed.metaUsed, false);
    assert.equal(composed.markdown, restating);

    const continuing = "터미널을 새로 열고 아래 명령으로 버전이 나오는지 봅니다. 버전이 나오면 설치는 된 것입니다.\n\n## 설치 여부 확인";
    assert.equal(composePublishMarkdown(continuing, meta).metaUsed, true);
  });
});
