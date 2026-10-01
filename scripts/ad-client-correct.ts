import "../envConfig";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { db, closeDb, getAdsenseConfig, dataDir } from "../src/lib/db";
import { blogUrl } from "../src/lib/blog-url";
import { enqueueJob, claimJob, heartbeatJob, completeJob, failJob, type ClaimedJob } from "../src/lib/jobs";
import { correctPublishedPost, AdClientBrowserError } from "../src/lib/ad-client-browser";
import { correctAdClient, extractPublishedBody, repairRenderedAltQuotes, SOURCE_AD_CLIENT, TARGET_AD_CLIENT, AD_SLOT, type AdClientCorrectionReport } from "../src/lib/ad-client-correction";

type ManifestPage = { url: string; replacements?: number; error?: string };

function arg(name: string) { return process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3); }
const runDir = path.resolve(arg("run") ?? "");
const apply = process.argv.includes("--apply");
const only = arg("post");
// --posts=500,425 runs several posts in priority order; --parallel opens that many editors at once
// so CAPTCHAs can be solved back to back. The batch holds tistory.write for its whole duration.
const postList = arg("posts")?.split(",").map(s => s.trim()).filter(Boolean);
const parallel = Number(arg("parallel") ?? 1);
const limit = Number(arg("limit") ?? postList?.length ?? 1);
// Single-post repair for image alts whose quotes broke the public HTML (and so the scan).
const repairImageAlt = process.argv.includes("--repair-image-alt");
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort(signal));
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function save(file: string, value: unknown) {
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

function decode(value: string) {
  return value.replace(/&(amp|quot|apos|lt|gt|mdash|ndash|middot|nbsp|hellip|lsquo|rsquo|ldquo|rdquo|#\d+|#x[\da-f]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const number = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : whole;
    }
    return ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", mdash: "\u2014", ndash: "\u2013", middot: "\u00b7", nbsp: "\u00a0", hellip: "\u2026", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d" } as Record<string, string>)[code.toLowerCase()] ?? whole;
  });
}

async function publicPost(url: string) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), cache: "no-store" });
  if (!response.ok) throw new Error(`Public HTTP ${response.status}`);
  const html = await response.text();
  const body = extractPublishedBody(repairImageAlt ? repairRenderedAltQuotes(html) : html);
  const title = decode(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? "").trim();
  if (!title) throw new Error("Public title unavailable");
  return { html, body, title };
}

async function main() {
  if (!arg("run") || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error("Use --run=<scan directory> [--post=603] [--limit=1] [--apply]");
  if (repairImageAlt && !only) throw new Error("--repair-image-alt requires --post");
  if (only && postList) throw new Error("Use either --post or --posts");
  if (postList && !postList.every(p => /^[1-9]\d*$/.test(p))) throw new Error("--posts must be comma-separated post numbers");
  if (!Number.isSafeInteger(parallel) || parallel < 1 || parallel > 15) throw new Error("--parallel must be between 1 and 15");
  if (parallel > 1 && (!postList || !apply || process.argv.includes("--resume-unchanged"))) {
    throw new Error("--parallel requires --posts and --apply, and cannot resume unresolved submissions");
  }
  if (!runDir.startsWith(`${path.join(dataDir(), "ad-client-corrections")}${path.sep}`)) throw new Error("Unexpected archive directory");
  const manifest = JSON.parse(fs.readFileSync(path.join(runDir, "manifest.json"), "utf8")) as {
    blog: string; sourceClient: string; targetClient: string; slot: string;
    pages: ManifestPage[];
  };
  if (manifest.blog !== blogUrl().replace(/\/$/, "") || manifest.sourceClient !== SOURCE_AD_CLIENT ||
      manifest.targetClient !== TARGET_AD_CLIENT || manifest.slot !== AD_SLOT) throw new Error("Manifest scope mismatch");
  if (apply) {
    const config = getAdsenseConfig();
    if (config?.clientId !== TARGET_AD_CLIENT || config.slotId !== AD_SLOT) throw new Error("Configured AdSense pair changed");
  }
  const eligible = manifest.pages.filter(p => ((p.replacements ?? 0) > 0 || (repairImageAlt && p.error)) && (!only || new URL(p.url).pathname === `/${only}`));
  // Keep the operator's --posts order (priority order), not manifest order.
  const selected = postList
    ? postList.map(p => {
        const page = eligible.find(row => new URL(row.url).pathname === `/${p}`);
        if (!page) throw new Error(`Post ${p} is not a correction target in this scan`);
        return page;
      })
    : eligible;
  if (!selected.length) throw new Error("No matching correction targets");
  const resultsDir = path.join(runDir, "results");
  fs.mkdirSync(resultsDir, { recursive: true, mode: 0o700 });
  if (process.argv.includes("--report")) {
    const rescanned = arg("scan") ? JSON.parse(fs.readFileSync(path.join(path.resolve(arg("scan")!), "manifest.json"), "utf8")) : null;
    if (rescanned && rescanned.blog !== manifest.blog) throw new Error("Report scan scope mismatch");
    const diagnostics = fs.readdirSync(runDir).filter(name => /^five-public-dom-diagnostic-.*\.json$/.test(name));
    const supplemental = diagnostics.flatMap(name => JSON.parse(fs.readFileSync(path.join(runDir, name), "utf8")).pages)
      .filter(row => row.targetCount > 0);
    const targets = [
      ...manifest.pages.filter(row => (row.replacements ?? 0) > 0).map(row => ({ url: row.url, replacements: row.replacements!, manual: false })),
      ...supplemental.map(row => ({ url: row.url as string, replacements: row.targetCount as number, manual: true })),
    ];
    const pages = targets.map(row => {
      const postId = Number(new URL(row.url).pathname.slice(1));
      const journal = path.join(resultsDir, `${postId}.json`);
      const result = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, "utf8")) : null;
      const fresh = rescanned?.pages.find((item: { url: string }) => item.url === row.url);
      if (result?.state === "verified" && fresh && (fresh.error || fresh.replacements !== 0 || fresh.alreadyCorrect < row.replacements)) {
        throw new Error(`Verified post ${postId} failed the final rescan`);
      }
      return { ...row, postId, state: result?.state ?? (row.manual ? "manual-html-review" : "pending"), lastError: result?.error ?? null };
    });
    const verified = pages.filter(row => row.state === "verified");
    const summary = { generatedAt: new Date().toISOString(), blog: manifest.blog, sourceClient: SOURCE_AD_CLIENT, targetClient: TARGET_AD_CLIENT, slot: AD_SLOT,
      publicPostsScanned: manifest.pages.length, targets: pages.length, targetAds: pages.reduce((n, row) => n + row.replacements, 0),
      verifiedPosts: verified.length, verifiedAds: verified.reduce((n, row) => n + row.replacements, 0),
      remainingPosts: pages.length - verified.length, remainingAds: pages.filter(row => row.state !== "verified").reduce((n, row) => n + row.replacements, 0),
      rescan: arg("scan") ?? null, blocker: "Kakao CAPTCHA must be solved manually for each edit; no automatic bypass", pages };
    save(path.join(runDir, "results-summary.json"), summary);
    save(path.join(runDir, "remaining-targets.json"), pages.filter(row => row.state !== "verified"));
    console.log(JSON.stringify({ ...summary, pages: undefined, report: path.join(runDir, "results-summary.json") }, null, 2));
    return;
  }
  const conn = db();
  const owner = `${os.hostname()}:ad-correction:${process.pid}`;
  // Parallel mode: one batch lease on tistory.write keeps the publish worker out for the whole run,
  // and each post takes its own per-post lease so editors can be open at the same time.
  const batch = parallel > 1 ? conn.transaction(() => {
    const queued = enqueueJob("ad-client.correct-batch", { posts: postList, runDir }, { maxAttempts: 1, resourceKey: "tistory.write" });
    const claimed = claimJob({ id: queued.job.id, owner, leaseMs: 60_000 });
    if (!claimed) throw new Error("Another Tistory writer owns the lease; no edit started");
    return claimed;
  }).immediate() as ClaimedJob : null;
  const batchTimer = batch && setInterval(() => {
    try {
      const state = heartbeatJob(batch.id, batch.lease_token);
      if (!state.ok || state.cancelRequested) controller.abort("Batch lease lost or cancellation requested");
    } catch { controller.abort("Batch heartbeat failed"); }
  }, 1_000);

  async function applyCorrection(target: ManifestPage, postId: number, journalPath: string,
    before: Awaited<ReturnType<typeof publicPost>>, plan: AdClientCorrectionReport) {
    const job = conn.transaction(() => {
      if (conn.prepare("SELECT 1 FROM rewrite_apply_attempts WHERE post_id = ? AND state IN ('submitting','uncertain')").get(String(postId))) {
        throw new Error(`Post ${postId} has unresolved rewrite`);
      }
      const queued = enqueueJob("ad-client.correct", { postId, url: target.url, runDir },
        { maxAttempts: 1, resourceKey: batch ? `ad-client.correct:${postId}` : "tistory.write" });
      const claimed = claimJob({ id: queued.job.id, owner, leaseMs: 60_000 });
      if (!claimed) throw new Error("Another Tistory writer owns the lease; no edit started");
      return claimed;
    }).immediate() as ClaimedJob;
    const active = new AbortController();
    const abort = () => active.abort(controller.signal.reason);
    controller.signal.addEventListener("abort", abort, { once: true });
    const timer = setInterval(() => {
      try {
        const state = heartbeatJob(job.id, job.lease_token);
        if (!state.ok || state.cancelRequested) active.abort("Lease lost or cancellation requested");
      } catch { active.abort("Heartbeat failed"); }
    }, 1_000);
    const leaseValid = (id: number, token: string) => conn.prepare(`SELECT 1 FROM jobs j JOIN job_resource_leases r ON r.job_id = j.id
      WHERE j.id = ? AND j.lease_token = ? AND r.lease_token = ? AND j.status = 'running'
      AND j.cancel_requested_at_ms IS NULL AND j.lease_expires_at_ms > ? AND r.lease_expires_at_ms > ?`).get(id, token, token, Date.now(), Date.now());
    const attempt = `${postId}-${randomUUID()}`;
    let submitted = false;
    const journal: Record<string, unknown> = { postId, url: target.url, jobId: job.id, attempt, state: "preparing", startedAt: new Date().toISOString(), replacements: plan.replacements, requestDispatched: false };
    try {
      save(path.join(resultsDir, `${attempt}.public-before.json`), before);
      save(journalPath, journal);
      const outcome = await correctPublishedPost({
        postId, expectedTitle: before.title, headful: !process.argv.includes("--headless"), signal: active.signal, repairImageAlt,
        diagnosticsDir: resultsDir,
        onProgress: (message, percent) => console.log(`${postId} ${percent}% ${message}`),
        beforeWrite: async snapshot => {
          if (snapshot.replacements !== plan.replacements) throw new Error("Editor/public target count mismatch");
          save(path.join(resultsDir, `${attempt}.editor-backup.json`), snapshot);
          journal.state = "backed-up";
          journal.editorBackup = `${attempt}.editor-backup.json`;
          save(journalPath, journal);
        },
        onSubmissionStart: () => {
          conn.transaction(() => {
            active.signal.throwIfAborted();
            if (!leaseValid(job.id, job.lease_token)) throw new Error("Submission lease invalid");
            if (batch && !leaseValid(batch.id, batch.lease_token)) throw new Error("Batch lease invalid");
            journal.state = "submitting";
            save(journalPath, journal);
            submitted = true;
          }).immediate();
        },
        onRequestDispatch: () => {
          active.signal.throwIfAborted();
          journal.requestDispatched = true;
          save(journalPath, journal);
        },
      });
      // No PUT ever passed the route guard, so nothing was saved (usually an unsolved CAPTCHA timeout).
      if (!journal.requestDispatched) throw new Error("Save request was never sent (CAPTCHA not solved within 5 minutes?); public post unchanged");
      let verified = false;
      for (let check = 0; check < 5; check++) {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        const after = await publicPost(target.url);
        const checked = correctAdClient(after.body);
        if (after.title === before.title && checked.ok && checked.replacements === 0 && checked.alreadyCorrect >= plan.alreadyCorrect + plan.replacements && after.body === plan.html) {
          journal.state = "verified";
          journal.publicBodyHash = hash(after.body);
          journal.checkedAt = new Date().toISOString();
          journal.saveResult = outcome.saveResult;
          save(path.join(resultsDir, `${attempt}.public-after.json`), after);
          save(journalPath, journal);
          verified = true;
          break;
        }
      }
      if (!verified) throw new Error("Public body did not exactly match the authorized correction; stopping batch");
      if (!completeJob(job.id, job.lease_token, journal)) throw new Error("Completion lease lost");
      console.log(`${postId}: VERIFIED ${plan.replacements} replacements`);
    } catch (error) {
      journal.state = error instanceof AdClientBrowserError ? (error.requestDispatched ? "uncertain" : "not-submitted") : submitted && journal.requestDispatched ? "uncertain" : "not-submitted";
      journal.error = error instanceof Error ? error.message : String(error);
      journal.step = error instanceof AdClientBrowserError ? error.step : null;
      journal.finishedAt = new Date().toISOString();
      save(journalPath, journal);
      failJob(job.id, job.lease_token, String(journal.error), { retryable: false });
      throw error;
    } finally {
      clearInterval(timer);
      controller.signal.removeEventListener("abort", abort);
    }
  }

  const pending: Parameters<typeof applyCorrection>[] = [];
  try {
    let processed = 0;
    for (const target of selected) {
      controller.signal.throwIfAborted();
      const postId = Number(new URL(target.url).pathname.slice(1));
      if (!Number.isSafeInteger(postId) || postId <= 0) throw new Error("Numeric post URL required");
      const journalPath = path.join(resultsDir, `${postId}.json`);
      const previous = fs.existsSync(journalPath) ? JSON.parse(fs.readFileSync(journalPath, "utf8")) : null;
      if (previous?.state === "verified") continue;
      if (["submitting", "uncertain"].includes(previous?.state)) {
        if (!only || !process.argv.includes("--resume-unchanged")) throw new Error(`Post ${postId} has unresolved submission; inspect before resuming`);
        const current = await publicPost(target.url);
        const prior = JSON.parse(fs.readFileSync(path.join(resultsDir, `${previous.attempt}.public-before.json`), "utf8"));
        if (current.body !== prior.body || current.title !== prior.title) throw new Error("Public state changed; manual reconciliation required");
        console.log(`${postId}: operator-assisted retry after confirming the prior browser is closed and public body is unchanged`);
      }
      if (processed++ >= limit) break;
      const before = await publicPost(target.url);
      const plan = correctAdClient(before.body);
      if (!plan.ok) throw new Error(`Post ${postId}: ${plan.error}`);
      if (!plan.replacements && !repairImageAlt) {
        if (plan.alreadyCorrect < (target.replacements ?? 0)) throw new Error(`Post ${postId}: target ads disappeared`);
        save(journalPath, { postId, url: target.url, state: "verified", reason: "already-correct", checkedAt: new Date().toISOString() });
        console.log(`${postId}: already correct`);
        continue;
      }
      if (!apply) { console.log(JSON.stringify({ postId, title: before.title, replacements: plan.replacements, mode: "dry-run" })); continue; }
      if (batch) { pending.push([target, postId, journalPath, before, plan]); continue; }
      await applyCorrection(target, postId, journalPath, before, plan);
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
    if (!batch) return;

    // Each editor runs independently; one failure does not stop the others. Launches are staggered
    // so the browsers do not hit the editor at the same instant.
    const outcomes: { postId: number; ok: boolean; error?: string }[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(parallel, pending.length) }, async (_, lane) => {
      await new Promise(resolve => setTimeout(resolve, lane * 2_000));
      while (next < pending.length && !controller.signal.aborted) {
        const work = pending[next++];
        try {
          await applyCorrection(...work);
          outcomes.push({ postId: work[1], ok: true });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`${work[1]}: FAILED ${message}`);
          outcomes.push({ postId: work[1], ok: false, error: message });
        }
      }
    }));
    const failed = outcomes.filter(row => !row.ok);
    console.log(JSON.stringify({ verified: outcomes.filter(row => row.ok).map(row => row.postId), failed }, null, 2));
    if (!completeJob(batch.id, batch.lease_token, { outcomes })) throw new Error("Batch completion lease lost");
    if (failed.length) process.exitCode = 1;
  } catch (error) {
    if (batch) failJob(batch.id, batch.lease_token, error instanceof Error ? error.message : String(error), { retryable: false });
    throw error;
  } finally {
    if (batchTimer) clearInterval(batchTimer);
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(closeDb);
