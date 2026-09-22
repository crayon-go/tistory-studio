import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFactSheet, factSheetEvidenceBundle } from "../src/lib/fact-sheet";
import { runContentRepair, type ContentRepairDependencies } from "../src/lib/content-repair";
import { CONTENT_POLICY_VERSION } from "../src/lib/content-policy";

const sourceUrl = "https://code.visualstudio.com/blogs/2021/02/16/extension-bisect";
const selector = "/Keep in mind that extension bisect/";
const historical = `${sourceUrl} missing critical selector: ${selector}`;
const optional = `${sourceUrl}: HTTP 503`;
const paragraphs: Record<string, string[]> = {
  "https://code.visualstudio.com/docs/editing/intellisense": [
    "VS Code IntelliSense offers different types of completions for supported languages.",
    "VS Code IntelliSense features are powered by a language service for the selected language.",
    'Use "editor.quickSuggestions": to configure suggestions in the editor.',
    'Use "editor.suggestOnTriggerCharacters": to configure trigger characters.',
    "You can trigger IntelliSense from the editor command menu.",
    "If you find IntelliSense has stopped working, check the language service.",
    "Visual Studio Code IntelliSense is provided for the supported language.",
  ],
  "https://code.visualstudio.com/docs/configure/keybindings": [
    "VS Code gives you precise control over when your keyboard shortcuts are enabled.",
    "Rules are evaluated from bottom to top in the configured list.",
    "The first rule that matches both the key and when clause is selected.",
    "VS Code keeps track of the keyboard shortcuts you have customized in the keybindings.json file.",
    "To troubleshoot keyboard shortcut problems, inspect the matched rule.",
    "Right-click a rule and select Show Same Keybindings from the menu.",
    "You can then press your desired keyboard shortcut to inspect it.",
  ],
  [sourceUrl]: [
    "Use Help: Start Extension Bisect to begin the investigation.",
    "Keep in mind that extension bisect depends on reproducing the problem.",
    "Lastly, you might notice that bisect changes which extensions are enabled.",
  ],
  "https://code.visualstudio.com/docs/configure/settings": [
    "VS Code stores setting values in a settings.json file for the selected scope.",
    "You can also review and edit the settings.json file directly in the editor.",
  ],
};

async function collect(transform: (url: string, lines: string[]) => string[] = (_url, lines) => lines) {
  return buildFactSheet({ title: "VS Code 설정 설명", keyword: null }, {
    fetch: (async (input) => {
      const url = String(input);
      assert.ok(paragraphs[url], `unexpected source: ${url}`);
      return new Response(`<article>${transform(url, [...paragraphs[url]]).map((line) => `<p>${line}</p>`).join("")}</article>`);
    }) as typeof fetch,
  });
}

async function repair(fetchEvidence: NonNullable<ContentRepairDependencies["fetchEvidence"]>, errors = [historical, optional]) {
  return runContentRepair({
    content: { title: "VS Code 설정 설명", metaDescription: "설정 문서를 확인합니다.", bodyMd: "공식 문서에서 설정을 확인하세요." },
    evidenceBundle: { policyVersion: CONTENT_POLICY_VERSION, collectedAt: "2026-01-01", entries: [] },
    collectionErrors: errors,
  }, { fetchEvidence, rewrite: async () => { throw new Error("unexpected rewrite"); } });
}

describe("explicit critical source coverage receipts", () => {
  it("retires a matching historical critical failure only after a successful covered refetch", async () => {
    const sheet = await collect();
    assert.deepEqual(sheet.errors, []);
    assert.ok(sheet.coverage?.some((receipt) => receipt.sourceUrl === sourceUrl && receipt.selector === selector && receipt.retrievedAt));
    const budgetFailure = `${sourceUrl} critical selector exceeds excerpt budget (800): ${selector}`;
    const result = await repair(async () => ({ entries: factSheetEvidenceBundle(sheet).entries, errors: sheet.errors, coverage: sheet.coverage }), [historical, budgetFailure, optional]);
    assert.deepEqual(result.collectionErrors, [optional]);
    assert.ok(["PASSED", "PASSED_WITH_WARNINGS"].includes(result.qualityState));
    assert.equal(result.attempts[0].result, "evidence_fetched");
    assert.deepEqual(result.attempts[0].collectionErrors, [historical, budgetFailure, optional]);
    assert.deepEqual(result.attempts[0].resolvedCollectionErrors, [historical, budgetFailure]);
    assert.deepEqual(result.attempts[0].coverage, sheet.coverage);
    assert.equal(result.audit.findings.some((finding) => finding.code === "critical_official_evidence_incomplete"), false);
  });

  it("retains the block when the same source has only partial selector coverage", async () => {
    const sheet = await collect((url, lines) => url === sourceUrl ? lines.filter((line) => !line.startsWith("Keep in mind")) : lines);
    assert.ok(sheet.coverage?.some((receipt) => receipt.sourceUrl === sourceUrl));
    assert.equal(sheet.coverage?.some((receipt) => receipt.sourceUrl === sourceUrl && receipt.selector === selector), false);
    const result = await repair(async () => ({ entries: factSheetEvidenceBundle(sheet).entries, errors: sheet.errors, coverage: sheet.coverage }));
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
    assert.ok(result.collectionErrors.includes(historical));
    assert.deepEqual(result.attempts[0].resolvedCollectionErrors, []);
  });

  it("does not infer recovery from empty errors or unrelated source/selector coverage", async () => {
    const sheet = await collect();
    for (const errors of [
      [historical],
      [historical.replace(sourceUrl, `${sourceUrl}?different-source=1`)],
      [historical.replace(selector, "/A different required selector/")],
    ]) {
      const result = await repair(async () => ({
        entries: factSheetEvidenceBundle(sheet).entries,
        errors: [],
        coverage: errors[0] === historical ? undefined : sheet.coverage,
      }), errors);
      assert.equal(result.qualityState, "RESEARCH_REQUIRED");
      assert.deepEqual(result.collectionErrors, errors);
    }
  });

  it("does not issue satisfaction receipts for paragraphs excluded by excerpt budget", async () => {
    const sheet = await collect((url, lines) => url === sourceUrl
      ? lines.map((line) => line.startsWith("Keep in mind") ? `${line} ${"long passage ".repeat(100)}` : line)
      : lines);
    assert.ok(sheet.errors.includes(`${sourceUrl} critical selector exceeds excerpt budget (800): ${selector}`));
    assert.equal(sheet.coverage?.some((receipt) => receipt.sourceUrl === sourceUrl && receipt.selector === selector), false);
    const result = await repair(async () => ({ entries: factSheetEvidenceBundle(sheet).entries, errors: sheet.errors, coverage: sheet.coverage }));
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
    assert.ok(result.collectionErrors.includes(historical));
  });

  it("records every satisfied selector even when one retained paragraph satisfies two", async () => {
    const sheet = await collect((url, lines) => url.endsWith("/intellisense") ? [lines[0] + " " + lines[1], ...lines.slice(2)] : lines);
    assert.deepEqual(sheet.errors, []);
    const receipts = sheet.coverage?.filter((receipt) => receipt.sourceUrl.endsWith("/intellisense")) ?? [];
    assert.equal(receipts.length, paragraphs["https://code.visualstudio.com/docs/editing/intellisense"].length);
  });

  it("does not resolve historical failures when fresh failures contradict coverage", async () => {
    const sheet = await collect();
    const freshFailure = `${sourceUrl} critical selector exceeds excerpt budget (900): ${selector}`;
    const result = await repair(async () => ({ entries: factSheetEvidenceBundle(sheet).entries, coverage: sheet.coverage, errors: [freshFailure] }));
    assert.deepEqual(result.attempts[0].resolvedCollectionErrors, []);
    assert.ok(result.collectionErrors.includes(historical));
    assert.ok(result.collectionErrors.includes(freshFailure));
    assert.equal(result.qualityState, "RESEARCH_REQUIRED");
  });
});
