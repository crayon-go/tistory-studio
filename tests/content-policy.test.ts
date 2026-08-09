import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DRAFT_SYSTEM_PROMPT } from "../src/lib/anthropic";
import { CONTENT_POLICY, CONTENT_POLICY_VERSION, composePublishMarkdown } from "../src/lib/content-policy";
import { buildUserPrompt } from "../src/lib/draft-worker";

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
});
