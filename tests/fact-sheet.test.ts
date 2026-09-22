import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildFactSheet, formatFactSheet, factSheetEvidenceBundle, type FactSheet } from "../src/lib/fact-sheet";
import { auditContentSafety } from "../src/lib/content-safety";

// Offline fixtures retain the critical distinctions in the live official documents.
const officialPages: Record<string, string> = {
  "https://code.visualstudio.com/docs/editing/intellisense": `
    <nav><p>You can trigger IntelliSense NAVIGATION.</p></nav><main>
    <p>VS Code IntelliSense offers different types of completions, including language server suggestions, snippets, and simple word-based textual completions.</p>
    <p>VS Code IntelliSense features are powered by a language service. A language service provides intelligent code completions based on language semantics and an analysis of your source code.</p>
    <pre>{ "editor.quickSuggestions": { "other": true, "comments": false, "strings": false }, "editor.suggestOnTriggerCharacters": true }</pre>
    <p>You can trigger IntelliSense with <code>Ctrl+Space</code>.</p>
    <p>If you find IntelliSense has stopped working, the language service may not be running. Try restarting VS Code and this should solve the issue.</p>
    <p>Visual Studio Code IntelliSense is provided for JavaScript, TypeScript, JSON, HTML, CSS, SCSS, and Less out of the box. VS Code supports word-based completions for any programming language but can also be configured to have richer IntelliSense by installing a language extension.</p>
    </main><footer><p>You can trigger IntelliSense FOOTER.</p></footer>`,
  "https://code.visualstudio.com/docs/configure/keybindings": `
    <p>VS Code gives you precise control over when your keyboard shortcuts are enabled through the optional when clause. If your keyboard shortcut doesn't have a when clause, the keyboard shortcut is globally available at all times.</p>
    <li>Rules are evaluated from bottom to top.</li>
    <li>The first rule that matches both the key and when clause, is accepted.</li>
    <p>VS Code keeps track of the keyboard shortcuts you have customized in the keybindings.json file.</p>
    <p>To troubleshoot keyboard shortcut problems, you can execute the command Developer: Toggle Keyboard Shortcuts Troubleshooting.</p>
    <p>Right-click on an item in the list of keyboard shortcuts, and select Show Same Keybindings to view all entries with the same keyboard shortcut.</p>
    <p>You can then press your desired keyboard shortcut and check what keyboard shortcut VS Code detects and what command is invoked.</p>`,
  "https://code.visualstudio.com/blogs/2021/02/16/extension-bisect": `
    <p>The video below shows starting extension bisect via the Help: Start Extension Bisect command and then selecting either Good now or This is bad until the "bad" extension is identified.</p>
    <p>Keep in mind that extension bisect relies on you giving correct feedback.</p>
    <p>Lastly, you might notice that bisect is taking one extra step (log2(N) + 1). That's because it starts the first round by disabling all extensions.</p>`,
  "https://code.visualstudio.com/docs/configure/settings": `
    <p>VS Code stores setting values in a settings.json file.</p>
    <p>You can also review and edit the settings.json file directly by opening it in the editor with the Preferences: Open User Settings (JSON) or Preferences: Open Workspace Settings (JSON) command in the Command Palette.</p>`,
  "https://git-scm.com/book/en/v2/Git-Branching-Rebasing": `
    <p><strong>Do not rebase commits that exist outside your repository and that people may have based work on.</strong></p>
    <p>When you rebase stuff, you&#8217;re abandoning existing commits and creating new ones that are similar but different.</p>
    <p>If you only ever rebase commits that have never left your own computer, you’ll be just fine. If you rebase commits that have been pushed, but that no one else has based commits from, you’ll also be fine.</p>
    <p>Now, the snapshot pointed to by C4' is exactly the same as the one that was pointed to by C5 in the merge example. There is no difference in the end product of the integration, but rebasing makes for a cleaner history.</p>`,
  "https://git-scm.com/docs/git-merge": `
    <p>If all named commits are already ancestors of HEAD, git merge will exit early with the message "Already up to date."</p>
    <p>A merge stops if there’s a conflict that cannot be resolved automatically or if --no-commit was provided when initiating the merge. At that point you can run git merge --abort or git merge --continue.</p>
    <p>Incorporates changes from the named commits into the current branch.</p>
    <p>With <code>--ff</code>, when possible resolve the merge as a fast-forward (only update the branch pointer to match the merged branch; do not create a merge commit).</p>
    <p>With --no-ff, create a merge commit in all cases, even when the merge could instead be resolved as a fast-forward.</p>
    <p>If there were uncommitted worktree changes present when the merge started, git merge --abort will in some cases be unable to reconstruct these changes. It is therefore recommended to always commit or stash your changes before running git merge.</p>
    <p>Resolve the conflicts. Git will mark the conflicts in the working tree. Edit the files into shape and git add them to the index. Use git commit or git merge --continue to seal the deal.</p>`,
  "https://git-scm.com/docs/git-rebase": `
    <p>You want to transplant the commits you made on topic since it diverged from master (i.e. A, B, and C), on top of the current master. You can do this by running git rebase master while the topic branch is checked out.</p>
    <li>Update your branch to point to the final commit with the equivalent of git checkout -B &lt;branch&gt;.</li>
    <p>Transplant a series of commits onto a different starting point.</p>
    <p>If there is a merge conflict during this process, git rebase will stop at the first problematic commit and leave conflict markers.</p>
    <li>Resolve the conflict. You can mark the conflict as resolved with git add &lt;filename&gt;. After resolving all of the conflicts, you can continue the rebasing process with<pre>git rebase --continue</pre></li>
    <li>Stop the <code>git</code> <code>rebase</code> and return your branch to its original state with<pre>git rebase --abort</pre></li>
    <p>Abort the rebase operation and reset HEAD to the original branch.</p>`,
  "https://support.google.com/gemininotebook/answer/16206563?hl=en": `
    <li>On your device, open Gemini Notebook.</li>
    <li>To create a new notebook, select Create new notebook.</li>
    <li>To add a source, in the pop-up window, select Upload a source.</li>
    <li>Select the sources you want to upload for your notebook or discover new sources.</li>
    <li>The “Chat” panel displays a generated summary of all your sources.</li>
    <p>Tip: Each notebook is independent. Gemini Notebook can’t access information across multiple notebooks at the same time.</p>`,
  "https://support.google.com/gemininotebook/answer/16215270?hl=en": `
    <p>Tip: If the source content is too short, Gemini Notebook references the entire document without citing individual text from your source.</p>
    <p>A source is a copy or auto-synced version of the source document you import or upload to the app.</p>
    <li>Microsoft Word (docx), Text (txt), Markdown (md), PDF files (pdf), CSV (csv), and PowerPoint (pptx) files</li>
    <p>Each source can contain up to 500,000 words or up to 200MB for uploaded files. You can include up to 50 sources (for Free users).</p>
    <li>Ask for a summary of specific topics from your source directly in chat.</li>
    <li>Find an auto-generated summary of the entire source in the Source Guide.</li>
    <p>To get more focused summaries in the chat, ask specific questions about the information you're looking for.</p>
    <li>To chat with a specific set of sources in your Notebook, select them individually in the &quot;Source&quot; panel.</li>
    <li>PDFs uploaded through URLs are treated as PDF sources.</li>
    <li>Avoid uploading documents you don’t have rights to.</li>`,
  "https://support.google.com/gemininotebook/answer/16179559?hl=en": `
    <p>To answer your questions and perform actions, Gemini Notebook uses direct quotes, text, and images from your sources as citations. These citations help you check response accuracy.</p>
    <li>To get the full quoted text, hover over any citation.</li>
    <li>To navigate directly to the quote and review it in context, select a citation.</li>
    <li>To pin Gemini Notebook chat responses to the noteboard for your reference later, select Save to note.<ul><li>When you save a response as a note, the original format—including tables and clickable inline citations—gets saved.</li></ul></li>
    <p>You can use Gemini Notebook's agentic capabilities and advanced reasoning to take actions on your behalf.</p>
    <p>You can use this chat experience with or without sources to:</p>
    <p>These new functions are experimental and in early development. Gemini Notebook can make mistakes and do unexpected things. Be sure to double check it.</p>`,
  "https://support.google.com/gemininotebook/answer/16213268?hl=en": `
    <table><tr><th></th><th>Gemini Notebook Standard</th><th>Gemini Notebook in Plus</th><th>Gemini Notebook in Pro</th></tr>
    <tr><th colspan="4">Usage Limits (Subject to Change)</th></tr>
    <tr><th>Sources</th><td>50/notebook</td><td>100/notebook</td><td>300/notebook</td></tr></table>`,
  "https://support.google.com/gemininotebook/answer/16262519?hl=en": `
    <p>Important: The Gemini Notebook mobile app does not support this feature at this time.</p>
    <li>Save a chat response to notes: If you receive a response that you like, select Save to Note.<ul><li>Saved response notes aren’t editable once created.</li></ul></li>`,
};

const officialFetch: typeof fetch = async (input) => {
  const html = officialPages[String(input)];
  assert.ok(html, `Unexpected URL ${input}`);
  return new Response(html);
};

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
    assert.equal(factSheetEvidenceBundle(sheet).entries[1].type, "SYSTEM_CONTEXT");
    assert.ok(lines.some((line) => line.includes("SYSTEM_CONTEXT는 작성 시점 참고")));
    assert.ok(lines.some((line) => line.includes("source URL로 직접 연결")));
  });

  it("still emits anti-fabrication rules when sheet is sparse", () => {
    const lines = formatFactSheet({
      entries: [{ source: "system", fact: "오늘 날짜: 2026-07-03" }],
      errors: ["fetch failed"],
    });
    assert.ok(lines.some((l) => l.includes("근거가 없으면")));
  });

  it("collects VS Code official excerpts with an injected fetch", async () => {
    const sheet = await buildFactSheet({ title: "VS Code IntelliSense 오류", keyword: "vscode" }, { fetch: officialFetch });
    const official = sheet.entries.filter((entry) => entry.type === "OFFICIAL_SOURCE");
    assert.deepEqual(sheet.errors, []);
    assert.equal(official.length, 4);
    assert.equal(official.every((entry) => entry.excerpt && entry.sourceUrl?.startsWith("https://code.visualstudio.com")), true);
    assert.ok(official[0].fact.includes("language server suggestions, snippets, and simple word-based"));
    assert.ok(official[0].fact.includes("powered by a language service"));
    assert.ok(official[0].fact.includes('"editor.quickSuggestions":'));
    assert.ok(official[0].fact.includes('"editor.suggestOnTriggerCharacters":'));
    assert.equal(official[0].fact.split('"editor.quickSuggestions":').length, 2);
    assert.ok(!official[0].fact.includes("NAVIGATION"));
    assert.ok(!official[0].fact.includes("FOOTER"));
    assert.ok(official[1].fact.includes("first rule that matches both the key and when clause"));
    assert.ok(official[1].fact.includes("keybindings.json"));
    assert.ok(official[2].fact.includes("disabling all extensions"));
    assert.ok(official[3].fact.includes("setting values in a settings.json file"));
    assert.equal(official.every((entry) => entry.fact === entry.excerpt), true);
    assert.equal(formatFactSheet(sheet).filter((line) => line.includes("You can trigger IntelliSense")).length, 1);
    assert.equal(sheet.entries.some((entry) => entry.source === "system"), false);
    assert.ok(sheet.collectedAt);
    assert.ok(official.every((entry) => entry.retrievedAt));
    assert.ok(official.reduce((sum, entry) => sum + entry.fact.length, 0) <= 6000);
  });

  it("collects Git comparison and shared-history warnings verbatim within the topic budget", async () => {
    const warning = "Do not rebase commits that exist outside your repository and that people may have based work on.";
    const sheet = await buildFactSheet({ title: "Git merge vs rebase 초보 선택", keyword: null }, { fetch: officialFetch });
    assert.deepEqual(sheet.errors, []);
    assert.equal(sheet.entries.length, 3);
    assert.ok(sheet.entries[0].fact.startsWith(warning));
    assert.ok(sheet.entries[0].fact.includes("you\u2019re abandoning existing commits"));
    assert.ok(sheet.entries[0].fact.includes("pushed, but that no one else has based commits from"));
    assert.ok(sheet.entries[1].fact.includes('"Already up to date."'));
    assert.ok(sheet.entries[1].fact.includes("With --no-ff"));
    assert.ok(sheet.entries[1].fact.includes("At that point you can run git merge --abort"));
    assert.ok(sheet.entries[1].fact.includes("unable to reconstruct these changes"));
    assert.ok(sheet.entries[2].fact.includes("git rebase master while the topic branch is checked out"));
    assert.ok(sheet.entries[2].fact.includes("Update your branch to point to the final commit"));
    assert.ok(sheet.entries[2].fact.includes("with git rebase --abort"));
    assert.ok(sheet.entries.reduce((sum, entry) => sum + entry.fact.length, 0) <= 6000);
    const again = await buildFactSheet({ title: "Git merge vs rebase", keyword: null }, { fetch: officialFetch });
    assert.deepEqual(again.entries.map((entry) => entry.fact), sheet.entries.map((entry) => entry.fact));
  });

  it("collects NotebookLM upload, PDF, summary and citation instructions from discovered Google articles", async () => {
    const sheet = await buildFactSheet({ title: "NotebookLM PDF 출처기반요약 만드는법", keyword: null }, { fetch: officialFetch });
    assert.deepEqual(sheet.errors, []);
    assert.equal(sheet.entries.length, 5);
    assert.ok(sheet.entries[0].fact.includes("Upload a source"));
    assert.ok(sheet.entries[1].fact.includes("PDF files (pdf)"));
    assert.ok(sheet.entries[1].fact.includes('"Source" panel'));
    assert.ok(sheet.entries[2].fact.includes("select a citation"));
    assert.ok(sheet.entries[1].fact.includes("without citing individual text"));
    assert.ok(sheet.entries[2].fact.includes("with or without sources"));
    assert.ok(sheet.entries[2].fact.includes("can make mistakes"));
    assert.ok(!sheet.entries[2].fact.includes("Chat responses in Gemini Notebook only use data"));
    assert.ok(sheet.entries[3].fact.includes("Gemini Notebook Standard Gemini Notebook in Plus"));
    assert.ok(sheet.entries[3].fact.includes("Sources 50/notebook 100/notebook 300/notebook"));
    assert.ok(sheet.entries[3].fact.includes("Subject to Change"));
    assert.ok(sheet.entries[4].fact.includes("mobile app does not support this feature"));
    assert.ok(sheet.entries.reduce((sum, entry) => sum + entry.fact.length, 0) <= 6000);
  });

  it("retains successful receipts and reports HTTP, network and navigation-only failures by URL", async () => {
    for (const failure of ["http", "network", "navigation"]) {
      const fetchImpl = async (input: string | URL | Request) => {
        if (String(input).includes("keybindings")) {
          if (failure === "http") return new Response("Unavailable", { status: 503 });
          if (failure === "network") throw new Error("network unavailable");
          return new Response("<nav><p>To troubleshoot keyboard shortcut problems, visit the docs.</p></nav><script><p>To troubleshoot keyboard shortcut problems, visit the docs.</p></script><footer><p>To troubleshoot keyboard shortcut problems, visit the docs.</p></footer>");
        }
        return officialFetch(input);
      };
      const sheet = await buildFactSheet({ title: "VS Code IntelliSense", keyword: null }, { fetch: fetchImpl as typeof fetch });
      assert.equal(sheet.entries.length, 3);
      assert.ok(sheet.errors.length > 0);
      assert.ok(sheet.errors.every((error) => error.includes("https://code.visualstudio.com/docs/configure/keybindings")));
      const audit = auditContentSafety({ title: "VS Code 안내", bodyMd: "VS Code 문서를 참고합니다.",
        metaDescription: null, finalLead: "VS Code 안내", evidenceBundle: factSheetEvidenceBundle(sheet), collectionErrors: sheet.errors });
      // Navigation-only HTML misses mandatory selectors; transport failures alone do not prove a critical gap.
      assert.equal(audit.findings.some((finding) => finding.code === "critical_official_evidence_incomplete" && finding.level === "block"), failure === "navigation");
      assert.equal(audit.qualityState, failure === "navigation" ? "RESEARCH_REQUIRED" : "PASSED");
    }
  });

  it("reports missing and over-budget critical selectors without dropping other verified paragraphs", async () => {
    const url = "https://git-scm.com/book/en/v2/Git-Branching-Rebasing";
    for (const reason of ["missing", "budget"]) {
      const fetchImpl: typeof fetch = async (input) => {
        if (String(input) !== url) return officialFetch(input);
        const html = officialPages[url].replace(/<p>If you only ever rebase commits[\s\S]*?<\/p>/,
          reason === "missing" ? "" : `<p>If you only ever rebase commits ${"long paragraph ".repeat(200)}</p>`);
        return new Response(html);
      };
      const sheet = await buildFactSheet({ title: "Git merge vs rebase", keyword: null }, { fetch: fetchImpl });
      assert.equal(sheet.entries.length, 3);
      assert.equal(sheet.errors.length, 1);
      assert.ok(sheet.errors[0].includes(url));
      assert.ok(sheet.errors[0].includes("If you only ever rebase commits"));
      assert.ok(sheet.errors[0].includes(reason === "missing" ? "missing critical selector" : "exceeds excerpt budget"));
      assert.ok(sheet.entries[0].fact.includes("Do not rebase commits"));
      assert.ok(!sheet.entries[0].fact.includes("long paragraph"));
      for (const collectionErrors of [sheet.errors, JSON.stringify(sheet.errors)]) {
        const audit = auditContentSafety({ title: "Git 안내", bodyMd: "Git 공식 문서를 참고합니다.",
          metaDescription: null, finalLead: "Git 안내", evidenceBundle: factSheetEvidenceBundle(sheet), collectionErrors });
        const finding = audit.findings.find((item) => item.code === "critical_official_evidence_incomplete");
        assert.equal(finding?.level, "block");
        assert.equal(finding?.sample, sheet.errors[0]);
        assert.equal(audit.qualityState, "RESEARCH_REQUIRED");
      }
    }
  });

  it("does not claim complete coverage when a critical sample exception disappears", async () => {
    const cases = [
      { title: "VS Code IntelliSense", url: "https://code.visualstudio.com/docs/editing/intellisense", remove: /"editor\.quickSuggestions": \{[^}]+\},/, selector: "quickSuggestions" },
      { title: "VS Code IntelliSense", url: "https://code.visualstudio.com/docs/editing/intellisense", remove: /"editor\.suggestOnTriggerCharacters": true/, selector: "suggestOnTriggerCharacters" },
      { title: "NotebookLM PDF 요약", url: "https://support.google.com/gemininotebook/answer/16215270?hl=en", remove: /<p>Tip: If the source content is too short[\s\S]*?<\/p>/, selector: "source content is too short" },
      { title: "NotebookLM PDF 요약", url: "https://support.google.com/gemininotebook/answer/16213268?hl=en", remove: /<tr><th>Sources[\s\S]*?<\/tr>/, selector: "Sources 50" },
      { title: "NotebookLM PDF 요약", url: "https://support.google.com/gemininotebook/answer/16262519?hl=en", remove: /<p>Important:[\s\S]*?<\/p>/, selector: "mobile app does not support" },
    ];
    for (const { title, url, remove, selector } of cases) {
      const fetchImpl: typeof fetch = async (input) => String(input) === url
        ? new Response(officialPages[url].replace(remove, ""))
        : officialFetch(input);
      const sheet = await buildFactSheet({ title, keyword: null }, { fetch: fetchImpl });
      assert.equal(sheet.errors.length, 1, `${title}: ${selector}`);
      assert.ok(sheet.errors[0].includes(`${url} missing critical selector:`));
      assert.ok(sheet.errors[0].includes(selector));
      assert.ok(sheet.entries.some((entry) => entry.sourceUrl === url));
    }
  });

  it("does not promote a pricing page HEAD check to verified product facts", async () => {
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit) => {
      assert.equal(init?.method, "HEAD");
      return new Response(null);
    };
    const sheet = await buildFactSheet({ title: "Cursor 요금", keyword: null }, { fetch: fetchImpl as typeof fetch });
    assert.equal(sheet.entries.length, 1);
    assert.equal(sheet.entries[0].type, "SYSTEM_CONTEXT");
    assert.ok(sheet.entries[0].fact.includes("미검증"));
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
    for (const [sheet, title, bodyMd, codes] of [
      [gemini, "Gemini 무료 플랜 비교", "Gemini 플랜의 기능과 한도를 비교합니다.", ["comparison_official_evidence_missing", "unsupported_title_commercial"]],
      [ollama, "Ollama 최신 버전 업데이트", "Ollama 최신 버전은 v1.2.3입니다. 백업 후 macOS에서 업데이트하고 버전 확인 후 실패하면 롤백합니다.", ["update_current_source_missing", "update_current_version_missing", "current_claim_official_evidence_missing", "unsupported_version"]],
    ] as const) {
      const bundle = factSheetEvidenceBundle(sheet);
      const audit = auditContentSafety({ title, bodyMd, metaDescription: null, finalLead: title, evidenceBundle: JSON.stringify(bundle) });
      for (const code of codes) assert.equal(audit.findings.some((finding) => finding.code === code), false, `${title}: ${code}`);
      for (const receipt of audit.evidenceReceipts ?? []) {
        assert.ok(bundle.entries.some((entry) => entry.id === receipt.evidenceId && entry.fact === receipt.fact && entry.sourceUrl === receipt.sourceUrl));
        assert.equal(receipt.match, "scoped_lexical");
      }
    }
  });
});
