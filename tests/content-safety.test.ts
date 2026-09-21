import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditContentSafety } from "../src/lib/content-safety";
import { CONTENT_POLICY_VERSION, type ContentEvidenceBundle } from "../src/lib/content-policy";

const emptyBundle: ContentEvidenceBundle = {
  policyVersion: CONTENT_POLICY_VERSION,
  collectedAt: "2026-07-12T00:00:00.000Z",
  entries: [],
};

describe("content safety audit", () => {
  it("does not treat dates in source URLs as claims, but still checks visible dates", () => {
    const input = { title: "VS Code 자동완성 점검", metaDescription: "자동완성을 점검합니다.", finalLead: "자동완성을 점검합니다.", evidenceBundle: emptyBundle };
    const urls = "[공식 블로그](https://code.visualstudio.com/blogs/2021/02/16/extension-bisect) 및 https://example.test/2021/02/16";
    assert.equal(auditContentSafety({ ...input, bodyMd: urls }).findings.some(item => item.code === "unsupported_date"), false);
    assert.equal(auditContentSafety({ ...input, bodyMd: `[2021년 2월에 출시](https://example.test/guide)` }).findings.some(item => item.code === "unsupported_date"), true);
  });
  it("does not accept SYSTEM_CONTEXT as evidence for product claims", () => {
    const audit = auditContentSafety({
      title: "도구 2026년 안내", metaDescription: "", finalLead: "도구 안내",
      bodyMd: "요금은 20달러이고 버전은 2.0입니다. 2026년 7월 출시됐습니다.",
      evidenceBundle: { ...emptyBundle, entries: [{ id: "system", type: "SYSTEM_CONTEXT", source: "system", sourceUrl: null, fact: "20달러 2.0 2026년 7월", retrievedAt: emptyBundle.collectedAt }] },
    });
    for (const code of ["unsupported_price", "unsupported_version", "unsupported_date", "unsupported_title_freshness"]) {
      assert.ok(audit.findings.some((finding) => finding.code === code), code);
    }
  });

  it("requires numeric boundaries while still accepting exact normalized official values", () => {
    for (const [fact, unsupported] of [["120달러, 12.0, 120GB", true], ["1.20달러, 12.0, 1,120GB", true], ["20 달러, 2.0, 20 GB", false]] as const) {
      const audit = auditContentSafety({
        title: "도구 사양", metaDescription: "", finalLead: "도구 사양",
        bodyMd: "요금 20달러, 버전 2.0, 저장 공간 20GB까지 제공됩니다.",
        evidenceBundle: { ...emptyBundle, entries: [{ id: "official", type: "OFFICIAL_SOURCE", source: "official", sourceUrl: "https://example.test", fact, retrievedAt: emptyBundle.collectedAt }] },
      });
      for (const code of ["unsupported_price", "unsupported_version", "unsupported_quota"]) {
        assert.equal(audit.findings.some((finding) => finding.code === code), unsupported, `${fact}: ${code}`);
      }
    }
  });
  it("does not confuse reader instructions or product capabilities with author experience", () => {
    const audit = auditContentSafety({
      title: "Ollama 업데이트 확인 순서",
      metaDescription: "Ollama 업데이트 전에 공식 릴리스를 확인하는 순서입니다.",
      bodyMd: [
        "Ollama는 로컬에서 모델을 직접 실행하게 해주는 도구입니다.",
        "업데이트 전에는 공식 릴리스 페이지에서 직접 확인하세요.",
        "문제가 해결되지 않으면 다음 설정을 확인합니다.",
        "브라우저도 설치 상태를 확인할 수 있습니다.",
      ].join("\n\n"),
      finalLead: "Ollama 업데이트 전에 공식 릴리스를 확인하는 순서입니다.",
      evidenceBundle: emptyBundle,
      strict: true,
    });
    assert.equal(audit.findings.some((item) => item.code === "unsupported_experience"), false);
  });

  it("still blocks explicit first-person or past direct experience without author evidence", () => {
    const audit = auditContentSafety({
      title: "도구 비교",
      metaDescription: "두 도구를 비교합니다.",
      bodyMd: "제가 직접 써봤고, 직접 측정했을 때 차이가 났습니다.",
      finalLead: "두 도구를 비교합니다.",
      evidenceBundle: emptyBundle,
      strict: true,
    });
    assert.equal(
      audit.findings.some(
        (item) => item.code === "unsupported_experience" && item.level === "block"
      ),
      true
    );
  });

  it("blocks high-confidence unsupported experience and commercial facts for current policy", () => {
    const audit = auditContentSafety({
      title: "도구 무료 요금과 설치 방법",
      metaDescription: "도구 설치와 요금 정책을 설명합니다.",
      bodyMd: "저도 직접 설치해 보니 5분 안에 끝났습니다. 요금은 월 20달러이고 무료 한도는 1GB까지입니다.",
      finalLead: "도구 설치와 요금 정책을 설명합니다.",
      evidenceBundle: emptyBundle,
      strict: true,
    });
    assert.equal(audit.findings.some((item) => item.code === "unsupported_experience" && item.level === "block"), true);
    assert.equal(audit.findings.some((item) => item.code === "unsupported_price" && item.level === "block"), true);
    assert.equal(audit.findings.some((item) => item.code === "unsupported_timing" && item.level === "block"), true);
    assert.equal(audit.findings.some((item) => item.code === "unsupported_quota" && item.level === "block"), true);
  });

  it("accepts exact official facts and author evidence", () => {
    const bundle: ContentEvidenceBundle = {
      ...emptyBundle,
      entries: [
        { id: "official-1", type: "OFFICIAL_SOURCE", source: "official", sourceUrl: "https://example.test", fact: "요금: 월 20달러, 무료 한도: 1GB", retrievedAt: emptyBundle.collectedAt },
        { id: "author-1", type: "AUTHOR_EVIDENCE", source: "author test", sourceUrl: null, fact: "직접 설치해 보니 설정 화면까지 확인함", retrievedAt: emptyBundle.collectedAt },
      ],
    };
    const audit = auditContentSafety({
      title: "도구 요금과 설치 방법",
      metaDescription: "도구 설치와 요금 정책을 설명합니다.",
      bodyMd: "제가 직접 설치해 보니 설정 화면까지 확인했습니다. 요금은 월 20달러이고 무료 한도는 1GB까지입니다.",
      finalLead: "도구 설치와 요금 정책을 설명합니다.",
      evidenceBundle: bundle,
      strict: true,
    });
    assert.equal(audit.findings.some((item) => item.code === "unsupported_experience"), false);
    assert.equal(audit.findings.some((item) => item.code === "unsupported_price"), false);
    assert.equal(audit.findings.some((item) => item.code === "unsupported_quota"), false);
  });

  it("downgrades new safety findings for legacy drafts", () => {
    const audit = auditContentSafety({
      title: "도구 5분 설치",
      metaDescription: null,
      bodyMd: "제가 직접 설치했습니다. 월 20달러입니다.",
      finalLead: "제가 직접 설치했습니다.",
      evidenceBundle: null,
      strict: false,
    });
    assert.equal(audit.findings.some((item) => item.level === "block"), false);
    assert.equal(audit.findings.some((item) => item.level === "warn"), true);
  });

  it("detects unsupported title counts, repeated filler, and malformed fences", () => {
    const repeated = "이 문단은 길이만 채우기 위해 같은 내용을 반복하며 독자에게 새로운 정보를 전혀 제공하지 않는 문단입니다. 구체적인 절차나 판단 기준 없이 같은 설명만 이어지므로 실제 글에서는 허용하면 안 됩니다.";
    const audit = auditContentSafety({
      title: "오류 해결법 7가지",
      metaDescription: "오류를 해결하는 절차를 설명합니다.",
      bodyMd: [`1. 하나`, `2. 둘`, repeated, repeated, repeated, "```bash", "npm -v"].join("\n\n"),
      finalLead: "오류를 해결하는 절차를 설명합니다.",
      evidenceBundle: emptyBundle,
      strict: true,
    });
    for (const code of ["unsupported_title_count", "repeated_filler", "malformed_fence"]) {
      assert.equal(audit.findings.some((item) => item.code === code && item.level === "block"), true, code);
    }
  });
});
