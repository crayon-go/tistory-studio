import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFactSheet, formatFactSheet, type FactSheet } from "../src/lib/fact-sheet";

describe("fact-sheet", () => {
  it("formats entries with sources and anti-fabrication rules", () => {
    const sheet: FactSheet = {
      entries: [
        { source: "npmjs.com/@anthropic-ai/claude-code", fact: "Claude Code CLI 최신 버전: 2.1.0" },
        { source: "system", fact: "오늘 날짜: 2026-07-03" },
      ],
      errors: [],
    };
    const lines = formatFactSheet(sheet);

    assert.ok(lines.some((l) => l.includes("EVIDENCE_BUNDLE")));
    assert.ok(lines.some((l) => l.includes("OFFICIAL_SOURCE")));
    assert.ok(lines.some((l) => l.includes("Claude Code CLI 최신 버전: 2.1.0")));
    // 창작 방지 지시가 항상 포함
    assert.ok(lines.some((l) => l.includes("근거 없는 숫자")));
    assert.ok(lines.some((l) => l.includes("1인칭 사용")));
  });

  it("still emits anti-fabrication rules when sheet is sparse", () => {
    const lines = formatFactSheet({
      entries: [{ source: "system", fact: "오늘 날짜: 2026-07-03" }],
      errors: ["fetch failed"],
    });
    assert.ok(lines.some((l) => l.includes("근거가 없으면")));
  });

  it("collects VS Code official excerpts with an injected fetch", async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("intellisense")) return new Response("<p>IntelliSense provides suggestion and completion support.</p>");
      if (url.includes("keybindings")) return new Response("<p>Keyboard shortcuts and keybindings can be customized.</p>");
      return new Response("<p>Extension Bisect helps identify a problem extension.</p>");
    };
    const sheet = await buildFactSheet({ title: "VS Code IntelliSense 오류", keyword: "vscode" }, { fetch: fetchImpl as typeof fetch });
    const official = sheet.entries.filter((entry) => entry.type === "OFFICIAL_SOURCE");
    assert.equal(official.length, 3);
    assert.equal(official.every((entry) => entry.excerpt && entry.sourceUrl?.startsWith("https://code.visualstudio.com")), true);
  });

  it("collects Gemini plan/help and Ollama release/install/update receipts without live calls", async () => {
    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("api.github.com")) {
        return new Response(JSON.stringify({ tag_name: "v1.2.3", published_at: "2026-07-12T00:00:00Z" }), { headers: { "Content-Type": "application/json" } });
      }
      if (url.includes("gemini.google.com/advanced")) return new Response("<p>Google AI plan includes Gemini features and storage.</p>");
      if (url.includes("support.google.com")) return new Response("<p>Gemini availability and plan limits are documented here.</p>");
      if (url.includes("download")) return new Response("<p>Download and install Ollama on macOS Windows or Linux.</p>");
      return new Response("<p>Use pull and version commands to update models.</p>");
    };
    const gemini = await buildFactSheet({ title: "Gemini 플랜 비교", keyword: "gemini" }, { fetch: fetchImpl as typeof fetch });
    assert.equal(gemini.entries.filter((entry) => entry.type === "OFFICIAL_SOURCE").length, 2);
    const ollama = await buildFactSheet({ title: "Ollama 업데이트", keyword: "ollama" }, { fetch: fetchImpl as typeof fetch });
    assert.equal(ollama.entries.filter((entry) => entry.type === "OFFICIAL_SOURCE").length, 3);
    assert.equal(ollama.entries.some((entry) => entry.fact.includes("v1.2.3")), true);
  });
});
