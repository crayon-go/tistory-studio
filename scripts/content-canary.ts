import "../envConfig";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

function arg(name: string) { return process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3); }
const samples = {
  vscode: { title: "VS Code 자동완성 안 뜰 때, 설정을 지우기 전에 확인할 것", keyword: "VS Code 자동완성 안 뜸 IntelliSense", category: "개발 & 기술/개발 환경", reader: "코딩을 시작했고 자동완성이 갑자기 사라졌지만 설정 전체를 초기화하고 싶지 않은 독자", intent: "troubleshooting", evidence: "Ctrl+Space 수동 호출, 언어 확장, 단축키 충돌, Extension Bisect와 원상복구를 공식 문서로 확인", image: "body1" },
  git: { title: "Git merge와 rebase 차이, 이미 공유한 브랜치는 무엇을 고를까", keyword: "Git merge rebase 차이", category: "개발 & 기술/개발 환경", reader: "Git 협업을 시작했고 개인 작업 브랜치와 이미 공유한 커밋에서 합치는 방식을 안전하게 고르고 싶은 독자", intent: "comparison", evidence: "fast-forward와 merge commit의 차이, rebase의 커밋 재적용, 공유 이력 재작성 위험과 중단 명령을 공식 문서로 확인", image: "body2" },
  notebook: { title: "NotebookLM PDF 요약, 답변에 붙은 출처까지 확인하는 순서", keyword: "NotebookLM PDF 요약 출처 확인", category: "AI & LLM/AI 활용 사례", reader: "긴 PDF를 요약하고 싶지만 AI의 답을 그대로 믿지 않고 원문 인용을 확인하고 싶은 비개발자", intent: "how_to", evidence: "지원되는 PDF 추가, 소스 선택, 구체적인 요약 질문, 인용 클릭과 메모 저장을 Google 공식 도움말로 확인. 공식 문서의 현재 제품명과 기존 검색어를 구분", image: "outro" },
} as const;

async function main() {
  const sampleKey = arg("sample") as keyof typeof samples;
  const stage = arg("stage") ?? "text";
  if (!samples[sampleKey] || !["text", "images", "review", "check", "export"].includes(stage)) throw new Error("Use --sample=vscode|git|notebook --stage=text|images|review|check|export --run=build/content-canary-... [--live]");
  if (["text", "images", "check"].includes(stage) && !process.argv.includes("--live")) throw new Error("Actual paid generation requires --live");
  const root = path.resolve(arg("run") ?? "");
  if (!root.startsWith(path.join(process.cwd(), "build", "content-canary-"))) throw new Error("Canary output must be a build/content-canary-* directory, never the operational data directory");
  const directory = path.join(root, sampleKey);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  process.env.TISTORY_DATA_DIR = directory;
  const { db, closeDb, dataDir } = await import("../src/lib/db");
  if (dataDir() !== directory) throw new Error("Database isolation failed");
  const conn = db();
  const save = (name: string, value: unknown) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value, null, 2), { mode: 0o600 });
  const topic = samples[sampleKey];
  const signal = AbortSignal.timeout(15 * 60_000);
  try {
    if (stage === "text") {
      if (conn.prepare("SELECT 1 FROM drafts LIMIT 1").get()) throw new Error("This sample already has a draft; use a new run directory to preserve its evidence");
      const { createDraftJobHandler, defaultDraftWorkerDependencies } = await import("../src/lib/draft-worker");
      const jobs = await import("../src/lib/jobs");
      const inserted = conn.prepare(`INSERT INTO topics (title,keyword,category,difficulty,status,reader_problem,search_intent,evidence_required,freshness_class)
        VALUES (?,?,?,1,'drafting',?,?,?,'evergreen')`).run(topic.title, topic.keyword, topic.category, topic.reader, topic.intent, topic.evidence);
      const payload = { topicId: Number(inserted.lastInsertRowid), expectedDraft: null };
      const queued = jobs.enqueueJob("draft", payload, { maxAttempts: 1 });
      const claimed = jobs.claimJob({ id: queued.job.id, owner: `content-canary:${process.pid}` });
      if (!claimed) throw new Error("Isolated job claim failed");
      let lastPhase = "";
      const timer = setInterval(() => jobs.heartbeatJob(claimed.id, claimed.lease_token), 1_000);
      try {
        const handler = createDraftJobHandler({
          ...defaultDraftWorkerDependencies,
          async generateDraft(...args) { const result = await defaultDraftWorkerDependencies.generateDraft(...args); save("generation.json", result); return result; },
          async humanize(input) { const result = await defaultDraftWorkerDependencies.humanize(input); save("humanized.json", result); return result; },
          async *generateThumbnails() { /* Images are generated in the separate live images stage. */ },
        });
        const result = await handler({ job: claimed, payload, signal,
          heartbeat: () => jobs.heartbeatJob(claimed.id, claimed.lease_token).ok,
          progress: progress => {
            const detail = progress.detail as { phase?: string; outputChars?: number } | undefined;
            if (detail?.phase && detail.phase !== lastPhase) { lastPhase = detail.phase; console.log(`${sampleKey}: ${lastPhase}`); }
            return jobs.updateJobProgress(claimed.id, claimed.lease_token, progress).ok;
          },
        });
        jobs.completeJob(claimed.id, claimed.lease_token, result);
      } catch (error) { jobs.failJob(claimed.id, claimed.lease_token, error instanceof Error ? error.message : String(error), { retryable: false }); throw error; }
      finally { clearInterval(timer); }
    }
    const draft = conn.prepare("SELECT * FROM drafts ORDER BY id DESC LIMIT 1").get() as {
      id: number; title: string; body_md: string; meta_description: string; tags: string; selected_thumbnail_key: string | null; revision: number;
    } | undefined;
    if (!draft) throw new Error("Generate text first");
    if (stage === "check") {
      save(`before-check-${Date.now()}.json`, draft);
      const { reviewDraft } = await import("../src/lib/draft-editorial");
      const { defaultEditorialReviewDependencies } = await import("../src/lib/editorial-review");
      const result = await reviewDraft({ draftId: draft.id, expectedRevision: draft.revision }, {
        ...defaultEditorialReviewDependencies,
        async repair(input) {
          if (arg("patch-response")) {
            const file = path.resolve(arg("patch-response")!);
            if (!file.startsWith(`${directory}${path.sep}`)) throw new Error("Patch replay must use a captured response from this isolated sample");
            return JSON.parse(fs.readFileSync(file, "utf8")).output;
          }
          const output = await defaultEditorialReviewDependencies.repair(input);
          save(`patch-response-${Date.now()}.json`, { output });
          return output;
        },
      }, { signal });
      save("recheck-result.json", result);
      console.log(`${sampleKey}: live editorial recheck ${result.verdict}`);
    }
    if (stage === "review") {
      const body = fs.readFileSync(path.join(directory, "reviewed-body.md"), "utf8").trim();
      const meta = JSON.parse(fs.readFileSync(path.join(directory, "reviewed-meta.json"), "utf8")) as { title: string; meta_description: string };
      if (!body || !meta.title || !meta.meta_description) throw new Error("Reviewed content is incomplete");
      const original = path.join(directory, "original");
      fs.mkdirSync(original, { mode: 0o700 });
      for (const name of ["draft.json", "article.md", "editorial.json", "audit.json", "images.json", "preview.html", "summary.json"]) {
        if (fs.existsSync(path.join(directory, name))) fs.copyFileSync(path.join(directory, name), path.join(original, name), fs.constants.COPYFILE_EXCL);
      }
      const { buildFactSheet, factSheetEvidenceBundle } = await import("../src/lib/fact-sheet");
      const { insertDraftContentAudit } = await import("../src/lib/content-audit-store");
      const evidence = await buildFactSheet({ title: meta.title, keyword: topic.keyword });
      save("reviewed-evidence.json", evidence);
      conn.transaction(() => {
        conn.prepare("UPDATE drafts SET title=?,meta_description=?,body_md=?,revision=revision+1,updated_at=datetime('now') WHERE id=?")
          .run(meta.title, meta.meta_description, body, draft.id);
        insertDraftContentAudit(conn, { draftId: draft.id, draftRevision: draft.revision + 1, title: meta.title, metaDescription: meta.meta_description, bodyMd: body,
          modelId: "manual-canary-review", generatedAt: new Date().toISOString(), evidenceBundle: factSheetEvidenceBundle(evidence), collectionErrors: evidence.errors });
      })();
    }
    if (stage === "images") {
      const { generateOneSlot } = await import("../src/lib/thumbnails");
      const { persistThumbnailAtomically, thumbnailUrl } = await import("../src/lib/thumbnail-storage");
      const { inheritDraftContentAudit } = await import("../src/lib/content-audit-store");
      const { extractArticleSections } = await import("../src/lib/article-layout");
      const raw = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draft.id) as { payload: string } | undefined;
      const cache = raw ? JSON.parse(raw.payload) : { slots: [], generatedAt: new Date().toISOString() };
      for (const key of ["main", topic.image] as const) {
        const existing = cache.slots.find((slot: { key: string; status: string }) => slot.key === key && slot.status === "done");
        if (existing && !(arg("replace") ?? "").split(",").includes(key)) continue;
        if (existing) {
          const rejected = path.join(directory, "rejected-images");
          fs.mkdirSync(rejected, { recursive: true, mode: 0o700 });
          const suffix = `${key}-${existing.candidate.contentHash}`;
          fs.copyFileSync(path.join(directory, "thumbnails", String(draft.id), `${key}.jpg`), path.join(rejected, `${suffix}.jpg`), fs.constants.COPYFILE_EXCL);
          fs.writeFileSync(path.join(rejected, `${suffix}.json`), JSON.stringify(existing, null, 2), { flag: "wx", mode: 0o600 });
        }
        if (key !== "main" && extractArticleSections(draft.body_md).length < 3) { console.log(`${sampleKey}: ${key} not applicable`); continue; }
        console.log(`${sampleKey}: generating ${key}`);
        const generated = await generateOneSlot(key, { title: draft.title, keyword: topic.keyword, category: topic.category, bodyFull: draft.body_md }, signal);
        if (!generated.candidate) { save(`image-error-${key}.json`, { error: generated.error }); throw new Error(generated.error ?? "Image generation failed"); }
        const { buffer, ...candidate } = generated.candidate;
        await persistThumbnailAtomically(draft.id, key, buffer, candidate.contentHash);
        const slot = { key, status: "done", candidate: { ...candidate, url: thumbnailUrl(draft.id, key, candidate.contentHash) } };
        cache.slots = cache.slots.filter((item: { key: string }) => item.key !== key).concat(slot);
        cache.generatedAt = new Date().toISOString();
        conn.prepare("INSERT INTO draft_thumbnails(draft_id,payload) VALUES (?,?) ON CONFLICT(draft_id) DO UPDATE SET payload=excluded.payload").run(draft.id, JSON.stringify(cache));
        if (key === "main") {
          conn.transaction(() => {
            const current = conn.prepare("SELECT revision FROM drafts WHERE id=?").get(draft.id) as { revision: number };
            conn.prepare("UPDATE drafts SET selected_thumbnail_key='main',revision=revision+1 WHERE id=?").run(draft.id);
            inheritDraftContentAudit(conn, draft.id, current.revision, current.revision + 1);
          })();
        }
        console.log(`${sampleKey}: ${key} saved, ${buffer.length} bytes`);
      }
    }
    const { buildPublishPreviewHtml } = await import("../src/lib/publish-plan");
    const { escapeHtml } = await import("../src/lib/utils");
    if (stage === "export" && fs.existsSync(path.join(directory, "reviewed-evidence.json"))) {
      const { insertDraftContentAudit } = await import("../src/lib/content-audit-store");
      const { factSheetEvidenceBundle } = await import("../src/lib/fact-sheet");
      const sheet = JSON.parse(fs.readFileSync(path.join(directory, "reviewed-evidence.json"), "utf8"));
      insertDraftContentAudit(conn, { draftId: draft.id, draftRevision: draft.revision, title: draft.title, metaDescription: draft.meta_description, bodyMd: draft.body_md,
        modelId: "manual-canary-review", generatedAt: new Date().toISOString(), evidenceBundle: factSheetEvidenceBundle(sheet), collectionErrors: sheet.errors });
    }
    const latest = conn.prepare("SELECT * FROM drafts WHERE id=?").get(draft.id) as typeof draft;
    const cached = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id=?").get(draft.id) as { payload: string } | undefined;
    const slots = cached ? JSON.parse(cached.payload).slots : [];
    const reviews = conn.prepare("SELECT verdict,scores,findings,confidence,validation_error,reviewed_at FROM draft_editorial_reviews WHERE draft_id=? ORDER BY id").all(draft.id);
    const audits = conn.prepare("SELECT evidence_bundle,claim_audit,quality_state,collection_errors FROM draft_content_audits WHERE draft_id=? ORDER BY id DESC LIMIT 1").get(draft.id);
    save("draft.json", latest); save("editorial.json", reviews); save("audit.json", audits); save("images.json", slots);
    fs.writeFileSync(path.join(directory, "article.md"), `# ${latest.title}\n\n${latest.meta_description}\n\n${latest.body_md}`, { mode: 0o600 });
    const body = buildPublishPreviewHtml(latest.body_md, latest.meta_description, { slots, selectedThumbnailKey: latest.selected_thumbnail_key, adsenseEnabled: true })
      .replace(/\/api\/drafts\/(\d+)\/thumbnails\/(main|body1|body2|outro)(\?v=[a-f0-9]+)?/g, "./thumbnails/$1/$2.jpg");
    fs.writeFileSync(path.join(directory, "preview.html"), `<!doctype html><html lang="ko"><meta charset="utf-8"><title>${escapeHtml(latest.title)}</title><style>body{font:17px/1.9 system-ui,sans-serif;color:#202020;background:#f5f6f7;margin:0}main{max-width:840px;margin:32px auto;padding:40px;background:white}h1{font-size:30px;line-height:1.4}h3{font-size:23px;margin-top:40px}p{margin:20px 0}a{color:#006d77}img{max-width:100%}table{width:100%;border-collapse:collapse}td,th{border:1px solid #ddd;padding:8px}pre{overflow:auto}</style><main><small>격리 생성 검수본 · 실제 광고 호출 없음 · 공개되지 않은 글</small><h1>${escapeHtml(latest.title)}</h1>${body}</main></html>`, { mode: 0o600 });
    save("summary.json", { sample: sampleKey, stage, directory, title: latest.title, bodyChars: latest.body_md.length, bodyHash: createHash("sha256").update(latest.body_md).digest("hex"), images: slots.filter((slot: { status: string }) => slot.status === "done").length, generatedAt: new Date().toISOString(), liveModelCalls: true, published: false });
    console.log(JSON.stringify({ sample: sampleKey, stage, directory, title: latest.title, chars: latest.body_md.length }));
  } finally { closeDb(); }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
