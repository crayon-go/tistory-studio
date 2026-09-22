import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { auditContentSafety, classifyRepairStrategy, evidenceSupports } from "../src/lib/content-safety";
import { CONTENT_POLICY_VERSION, type ContentEvidenceBundle } from "../src/lib/content-policy";

const emptyBundle: ContentEvidenceBundle = {
  policyVersion: CONTENT_POLICY_VERSION,
  collectedAt: "2026-07-12T00:00:00.000Z",
  entries: [],
};

function scopedAudit(bodyMd: string, fact: string, options: {
  title?: string;
  source?: string;
  type?: "OFFICIAL_SOURCE" | "AUTHOR_EVIDENCE";
} = {}) {
  return auditContentSafety({
    title: options.title ?? "Alpha 안내", metaDescription: null, finalLead: "Alpha 안내", bodyMd,
    evidenceBundle: { ...emptyBundle, entries: [{
      id: "receipt-1", type: options.type ?? "OFFICIAL_SOURCE", source: options.source ?? "official",
      sourceUrl: "https://example.test/facts", retrievedAt: emptyBundle.collectedAt, fact, excerpt: fact,
    }] },
  });
}

function hasFinding(audit: ReturnType<typeof auditContentSafety>, code: string) {
  return audit.findings.some((finding) => finding.code === code);
}

describe("content safety audit", () => {
  it("keeps explicit critical collection gaps blocking despite supported surviving facts", () => {
    const input = {
      title: "Alpha 안내", metaDescription: null, finalLead: "Alpha 안내", bodyMd: "Alpha 월 20달러",
      evidenceBundle: { ...emptyBundle, entries: [{
        id: "good", type: "OFFICIAL_SOURCE" as const, source: "Alpha official", sourceUrl: "https://example.test/facts",
        fact: "Alpha 월 20달러", retrievedAt: emptyBundle.collectedAt,
      }] },
    };
    assert.equal(auditContentSafety(input).qualityState, "PASSED");
    for (const error of [
      "https://example.test/facts missing critical selector: /required exception/",
      "https://example.test/facts critical selector exceeds excerpt budget (1600): /required exception/",
    ]) {
      for (const collectionErrors of [[error], JSON.stringify([error]), error, JSON.stringify(error), [error, error, "optional failure"]]) {
        const audit = auditContentSafety({ ...input, collectionErrors });
        const finding = audit.findings.find((item) => item.code === "critical_official_evidence_incomplete");
        assert.ok(finding);
        assert.equal(finding.level, "block");
        assert.equal(finding.area, "evidence");
        assert.equal(finding.sample, error);
        assert.equal(classifyRepairStrategy(finding), "fetch_official_source");
        assert.equal(audit.qualityState, "RESEARCH_REQUIRED");
        assert.equal(hasFinding(audit, "unsupported_price"), false);
        assert.ok(audit.evidenceReceipts?.some((receipt) => receipt.evidenceId === "good"));
      }
      for (const evidenceBundle of [input.evidenceBundle, { ...input.evidenceBundle, policyVersion: "legacy" }, null]) {
        const audit = auditContentSafety({ ...input, evidenceBundle, strict: false, collectionErrors: [error] });
        assert.equal(audit.findings.find((item) => item.code === "critical_official_evidence_incomplete")?.level, "warn");
        assert.equal(audit.findings.some((item) => item.level === "block"), false);
      }
    }
  });

  it("does not infer critical gaps from optional failures or malformed collection-error shapes", () => {
    for (const collectionErrors of [
      undefined, null, "", [], "[]", "null", "{}", "[malformed JSON",
      ["https://example.test/docs: https://example.test/docs HTTP 503", "https://example.test/docs: network unavailable"],
      ["https://example.test/docs relevant excerpt not found", "optional related article fetch failed"],
      ["https://example.test/docs: HTTP 503 missing critical selector: /message/"],
      ["https://example.test/docs missing critical selector:"],
      JSON.stringify([null, 503, { message: "https://example.test/docs missing critical selector: /not a string/" }]),
    ]) {
      const audit = auditContentSafety({ title: "Alpha 안내", bodyMd: "Alpha 안내", metaDescription: null, finalLead: "Alpha 안내",
        evidenceBundle: emptyBundle, collectionErrors });
      assert.equal(hasFinding(audit, "critical_official_evidence_incomplete"), false, JSON.stringify(collectionErrors));
      assert.equal(audit.qualityState, "PASSED");
    }
  });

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
    for (const [fact, unsupported] of [["120달러, 12.0, 120GB까지", true], ["1.20달러, 12.0, 1,120GB까지", true], ["20 달러, 2.0, 20 GB까지", false]] as const) {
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

  it("does not borrow a value from another product or another clause in the same receipt", () => {
    for (const fact of ["Beta 월 20달러", "Alpha 월 30달러. Beta 월 20달러", "Alpha 월 30달러, Beta 월 20달러", "Alpha 월 30달러이고 Beta 월 20달러"]) {
      assert.equal(hasFinding(scopedAudit("Alpha 월 20달러", fact), "unsupported_price"), true, fact);
    }
    assert.equal(hasFinding(scopedAudit("알파는 월 20달러", "베타는 월 20달러", { title: "알파 요금 안내" }), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("베타 가격 월 20달러", "알파 가격 월 20달러", { title: "알파 요금 안내" }), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("Alpha v2.0", "Beta v2.0"), "unsupported_version"), true);
    assert.equal(hasFinding(scopedAudit("Alpha 출시일 2026년 7월", "Beta 출시일 2026년 7월"), "unsupported_date"), true);
  });

  it("retains occurrences with the same price under different products and headings", () => {
    const audit = scopedAudit("## Alpha\n월 20달러\n\n## Beta\n월 20달러", "Alpha 월 20달러", { title: "Alpha vs Beta 요금 비교" });
    assert.equal(hasFinding(audit, "unsupported_price"), true);
    assert.equal(audit.evidenceReceipts?.filter((item) => item.code === "unsupported_price").length, 1);
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러. Beta 월 20달러", "Alpha 월 20달러"), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("## Alpha 월간 요금\n20달러", "Alpha 연간 요금 20달러"), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("## Alpha 월간 요금\n20달러", "Alpha 월간 요금 20달러"), "unsupported_price"), false);
    assert.equal(hasFinding(scopedAudit("## Alpha 무료 한도\n20GB", "Alpha 유료 한도 20GB"), "unsupported_quota"), true);
  });

  it("retains inherited products alongside local and nested plan tokens", () => {
    for (const plan of ["Pro 월 20달러", "### Pro\n월 20달러"]) {
      const body = `## Beta\n${plan}`;
      const wrong = scopedAudit(body, `## Alpha\n${plan}`, { title: "Alpha vs Beta 요금 비교" });
      assert.equal(hasFinding(wrong, "unsupported_price"), true, plan);
      assert.equal(wrong.evidenceReceipts?.some((receipt) => receipt.code === "unsupported_price"), false);
      const matching = scopedAudit(body, `## Beta\n${plan}`, { title: "Alpha vs Beta 요금 비교" });
      assert.equal(hasFinding(matching, "unsupported_price"), false, plan);
    }
    assert.equal(hasFinding(scopedAudit("## 베타\nPro 월 20달러", "## 알파\nPro 월 20달러"), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("## 베타\nPro 월 20달러", "## 베타\nPro 월 20달러"), "unsupported_price"), false);
  });

  it("keeps comparison ancestors from masking a conflicting product subsection", () => {
    const parent = "## Alpha vs Beta\n";
    for (const plan of ["Pro 월 20달러", "#### Pro\n월 20달러", "#### Pro\n##### 요금\n월 20달러"]) {
      const body = `${parent}### Beta\n${plan}`;
      const wrong = scopedAudit(body, `${parent}### Alpha\n${plan}`);
      assert.equal(hasFinding(wrong, "unsupported_price"), true, plan);
      assert.equal(wrong.evidenceReceipts?.some((receipt) => receipt.code === "unsupported_price"), false, plan);
      const matching = scopedAudit(body, `${parent}### Beta\n${plan}`);
      assert.equal(hasFinding(matching, "unsupported_price"), false, plan);
      assert.equal(matching.evidenceReceipts?.filter((receipt) => receipt.code === "unsupported_price").length, 1, plan);
    }
    const nested = `${parent}### Beta\n#### Pro\n월 20달러`;
    assert.equal(hasFinding(scopedAudit(nested, `${parent}### Beta\n#### Team\n월 20달러`), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit(nested, `${parent}### Beta\nPro 월 20달러`), "unsupported_price"), false);
    assert.equal(hasFinding(scopedAudit(nested, "## Beta\nPro 월 20달러"), "unsupported_price"), false);
    const namedPlan = `${parent}### Beta Pro\n#### Pro\n월 20달러`;
    assert.equal(hasFinding(scopedAudit(namedPlan, `${parent}### Alpha Pro\n#### Pro\n월 20달러`), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit(namedPlan, namedPlan), "unsupported_price"), false);
    const sibling = scopedAudit(`${parent}### Alpha\nPro 월 20달러\n### Beta\nPro 월 20달러`, `${parent}### Alpha\nPro 월 20달러`);
    assert.equal(hasFinding(sibling, "unsupported_price"), true);
    assert.equal(sibling.evidenceReceipts?.filter((receipt) => receipt.code === "unsupported_price").length, 1);
  });

  it("requires official source requirements and subjects in the same fact context", () => {
    for (const fact of ["Alpha 설치 안내.\nBeta free plan.", "Alpha 설치 안내. Beta free plan.", "## Alpha\n설치 안내\n## Beta\nfree plan"]) {
      const audit = scopedAudit("Alpha 무료 플랜의 기능과 제한을 비교합니다.", fact, { title: "Alpha 무료 플랜 비교", source: "Alpha official" });
      for (const code of ["comparison_official_evidence_missing", "unsupported_title_commercial"]) {
        assert.equal(hasFinding(audit, code), true, `${fact}: ${code}`);
      }
    }
    const update = scopedAudit("Alpha 최신 버전 업데이트", "Alpha 안내.\nBeta latest release version 2.0.", { title: "Alpha 최신 버전 업데이트" });
    for (const code of ["update_current_source_missing", "update_current_version_missing", "current_claim_official_evidence_missing", "unsupported_title_freshness"]) {
      assert.equal(hasFinding(update, code), true, code);
    }
    const matching = scopedAudit("Alpha 무료 플랜 비교", "Alpha free plan.\nBeta 설치 안내.", { title: "Alpha 무료 플랜 비교" });
    assert.equal(hasFinding(matching, "comparison_official_evidence_missing"), false);
    const heading = scopedAudit("Alpha 무료 플랜 비교", "## Alpha\nfree plan\n## Beta\n설치 안내", { title: "Alpha 무료 플랜 비교" });
    assert.equal(hasFinding(heading, "comparison_official_evidence_missing"), false);
  });

  it("keeps billing periods and dated prices distinct, including identical numeric amounts", () => {
    for (const [claim, fact] of [
      ["Alpha 월 20달러", "Alpha 연 20달러"],
      ["Alpha 월 20달러", "Alpha 월 20달러 연간 결제"],
      ["Alpha $20", "Alpha $20, billed annually"],
      ["Alpha $20, billed annually", "Alpha $20"],
      ["Alpha billed annually, $20", "Alpha $20"],
      ["Alpha billed annually $20", "Alpha $20, Beta billed annually"],
      ["Alpha 2026년 요금 월 20달러", "Alpha 2025년 요금 월 20달러"],
      ["Alpha 2026년 7월 요금 20달러", "Alpha 2026년 8월 요금 20달러"],
      ["Alpha 2026년 상반기 요금 20달러", "Alpha 2026년 하반기 요금 20달러"],
      ["Alpha $20/month", "Alpha $20/year"],
      ["Alpha 월 $20", "Alpha 연 $20"],
      ["Alpha 20달러/월", "Alpha 20달러/년"],
      ["Alpha 20달러", "Alpha 월 20달러"],
    ]) assert.equal(hasFinding(scopedAudit(claim, fact), "unsupported_price"), true, `${claim}: ${fact}`);
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러. Alpha 연 20달러", "Alpha 월 20달러"), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러", "Alpha costs $20/month"), "unsupported_price"), false);
  });

  it("keeps minimum, maximum, free, paid, approximate and quota denominator scope", () => {
    for (const [claim, fact] of [
      ["Alpha 20GB 이상", "Alpha 20GB 이하"],
      ["Alpha 최대 20GB", "Alpha 최소 20GB"],
      ["Alpha 무료 한도 20GB", "Alpha 유료 한도 20GB"],
      ["Alpha 20GB 제한", "Alpha 20GB 무제한"],
      ["Alpha 최대 20GB", "Alpha 20GB"],
      ["Alpha 사용자당 20GB", "Alpha 팀당 20GB"],
      ["Alpha 프로젝트당 20GB", "Alpha 파일당 20GB"],
      ["Alpha 계정당 20GB", "Alpha 워크스페이스당 20GB"],
      ["Alpha 일일 한도 20회", "Alpha 월간 한도 20회"],
      ["Alpha 약 20GB", "Alpha 20GB"],
      ["Alpha per user 20GB", "Alpha per team 20GB"],
      ["Alpha Team 20GB", "Alpha Pro 20GB"],
      ["Alpha up to 20GB", "Alpha at least 20GB"],
    ]) assert.equal(hasFinding(scopedAudit(claim, fact), "unsupported_quota"), true, `${claim}: ${fact}`);
    assert.equal(hasFinding(scopedAudit("Alpha 무료 한도 20GB", "Alpha free limit 20GB"), "unsupported_quota"), false);
    assert.equal(hasFinding(scopedAudit("Alpha 최대 20GB", "Alpha up to 20GB"), "unsupported_quota"), false);
  });

  it("does not equate units, currencies or ambiguous multi-value table rows", () => {
    for (const [claim, fact, code] of [
      ["Alpha 20GB", "Alpha 20MB", "unsupported_quota"],
      ["Alpha 20달러", "Alpha 20원", "unsupported_price"],
      ["Alpha 20만원", "Alpha 20원", "unsupported_price"],
      ["Alpha 월 20달러", "Alpha 월 120달러", "unsupported_price"],
      ["Alpha 월 20달러", "Alpha 월 1.20달러", "unsupported_price"],
      ["| Alpha | 월 20달러 | 연 30달러 |", "| Alpha | 월 30달러 | 연 20달러 |", "unsupported_price"],
    ]) assert.equal(hasFinding(scopedAudit(claim, fact), code), true, `${claim}: ${fact}`);
  });

  it("returns compatible source receipts without asserting semantic verification", () => {
    const audit = scopedAudit("Alpha 월 20달러", "Alpha 월 20 달러");
    assert.equal(hasFinding(audit, "unsupported_price"), false);
    assert.deepEqual(audit.evidenceReceipts, [{
      code: "unsupported_price", claim: "20달러", context: "Alpha 월 20달러",
      evidenceId: "receipt-1", sourceUrl: "https://example.test/facts", fact: "Alpha 월 20 달러", match: "scoped_lexical",
    }]);
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러", "월 20달러", { source: "Alpha 공식 요금" }), "unsupported_price"), false);
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러", "Beta 월 20달러", { source: "Alpha 공식 요금" }), "unsupported_price"), true);
  });

  it("does not erase meaningful qualifiers in the exported fragment helper", () => {
    for (const [claim, fact] of [["20GB 이상", "20GB 이하"], ["20GB 무료", "20GB 유료"], ["20GB 제한", "20GB 제공"]]) {
      assert.equal(evidenceSupports(claim, fact), false);
    }
    assert.equal(evidenceSupports("1,000 GB 이하", "한도: 1000GB 이하"), true);
    assert.equal(evidenceSupports("20달러", "120달러"), false);
    assert.equal(evidenceSupports("20달러", "1.20달러"), false);
  });

  it("requires author evidence for the same product, action and observation", () => {
    const claim = "제가 Alpha를 직접 설치해 보니 설정 화면까지 확인했습니다.";
    for (const fact of [
      "Beta를 직접 설치해 보니 설정 화면까지 확인함",
      "Alpha를 직접 측정해 보니 응답 속도를 확인함",
      "Alpha를 직접 설치해 보니 로그인 오류를 확인함",
    ]) assert.equal(hasFinding(scopedAudit(claim, fact, { type: "AUTHOR_EVIDENCE" }), "unsupported_experience"), true, fact);
    const fact = "Alpha를 직접 설치해 보니 설정 화면까지 확인함";
    assert.equal(hasFinding(scopedAudit(claim, fact, { type: "AUTHOR_EVIDENCE" }), "unsupported_experience"), false);
    assert.equal(hasFinding(scopedAudit(`${claim}\n제가 Beta를 직접 설치해 보니 설정 화면까지 확인했습니다.`, fact, { type: "AUTHOR_EVIDENCE" }), "unsupported_experience"), true);
    assert.equal(hasFinding(scopedAudit(claim, fact), "unsupported_experience"), true);
  });

  it("accepts relevant English official commercial and update facts, not unrelated sources", () => {
    const comparison = scopedAudit("| 대상 | 기능 |\n| Alpha | storage |\nAlpha 무료 플랜 안내", "Alpha free plan includes storage", { title: "Alpha 무료 플랜 비교" });
    for (const code of ["comparison_official_evidence_missing", "unsupported_title_commercial"]) assert.equal(hasFinding(comparison, code), false, code);
    const both = scopedAudit("Alpha와 Beta의 무료 플랜을 비교합니다.", "Alpha free plan includes storage. Beta free plan includes storage.", { title: "Alpha vs Beta 무료 플랜 비교" });
    assert.equal(hasFinding(both, "comparison_official_evidence_missing"), false);
    assert.equal(hasFinding(both, "unsupported_title_commercial"), false);
    assert.equal(hasFinding(scopedAudit("Alpha와 Beta 무료 플랜", "Alpha free plan", { title: "Alpha vs Beta 무료 플랜 비교" }), "comparison_official_evidence_missing"), true);
    const update = scopedAudit("Alpha 최신 버전 업데이트. 백업 후 macOS에서 실행하고 버전 확인 후 실패하면 롤백합니다.", "Alpha latest release version 2.0. Install Alpha to update.", { title: "Alpha 최신 버전 업데이트" });
    for (const code of ["update_current_source_missing", "update_current_version_missing", "current_claim_official_evidence_missing"]) assert.equal(hasFinding(update, code), false, code);
    assert.equal(hasFinding(scopedAudit("Alpha 무료 플랜", "Beta free plan", { title: "Alpha 무료 플랜 비교" }), "comparison_official_evidence_missing"), true);
    assert.equal(hasFinding(scopedAudit("Alpha 최신 버전", "Beta latest version 2.0", { title: "Alpha 최신 버전 업데이트" }), "update_current_source_missing"), true);
  });

  it("uses matching marker and minimum closing length for tilde and long fences", () => {
    for (const [open, inner, close] of [
      ["~~~text", "```", "~~~~"], ["````md", "```", "`````"], ["```js title=example", "~~~", "```"],
      ["   ~~~~ text", "~~~", "   ~~~~"],
    ]) {
      const audit = scopedAudit(`${open}\n제가 Alpha를 직접 측정했습니다. Alpha 월 20달러\n${inner}\n${close}`, "");
      for (const code of ["unsupported_price", "unsupported_experience", "malformed_fence"]) assert.equal(hasFinding(audit, code), false, `${open}: ${code}`);
    }
    for (const body of ["~~~~\nAlpha 월 20달러\n~~~", "```\nAlpha 월 20달러\n~~~", "~~~\nAlpha 월 20달러\n~~~ trailing text"]) {
      assert.equal(hasFinding(scopedAudit(body, ""), "malformed_fence"), true, body);
    }
    assert.equal(hasFinding(scopedAudit("Alpha 월 20달러 ~~~ inline ~~~", ""), "unsupported_price"), true);
    assert.equal(hasFinding(scopedAudit("~~~\nexample\n~~~\nAlpha 월 20달러", ""), "unsupported_price"), true);
  });
});
