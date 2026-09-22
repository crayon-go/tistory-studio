import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { parseEvidenceBundle } from "./content-policy";
import { inheritDraftContentAudit } from "./content-audit-store";
import { validateThumbnailBuffer } from "./thumbnail-quality";
import { buildVisualBrief, THUMBNAIL_PROMPT_VERSION, type DraftContext, type SlotResult } from "./thumbnails";
import { extractArticleSections, getBodyImageSectionIndexes, type BodyImageSlot } from "./article-layout";
import { stageThumbnail, thumbnailCandidateFilePath, thumbnailRootDir, thumbnailUrl, type StoredThumbnailCandidate } from "./thumbnail-storage";
import {
  BODY_SLOT_ORDER,
  SLOT_DEFAULTS,
  type SlotState,
  type ThumbnailCandidate,
  type ThumbSource,
} from "./thumbnails-types";

interface CachedPayload {
  slots: SlotState[];
  generatedAt: string;
}

export class ThumbnailConflictError extends Error {}

export function readThumbnailGenerationSnapshot(conn: Database.Database, draftId: number) {
  const row = conn.prepare(
    `SELECT d.title, d.body_md, d.revision, t.keyword, t.category, a.evidence_bundle, dt.payload
     FROM drafts d JOIN topics t ON t.id = d.topic_id
     LEFT JOIN draft_content_audits a ON a.draft_id = d.id AND a.draft_revision = d.revision
     LEFT JOIN draft_thumbnails dt ON dt.draft_id = d.id WHERE d.id = ?`
  ).get(draftId) as {
    title: string; body_md: string | null; revision: number; keyword: string | null;
    category: string; evidence_bundle: string | null; payload: string | null;
  } | undefined;
  if (!row) return null;
  const context: DraftContext = {
    title: row.title, bodyFull: row.body_md ?? "", keyword: row.keyword, category: row.category,
    evidence: parseEvidenceBundle(row.evidence_bundle)?.entries
      .filter((entry) => entry.type === "OFFICIAL_SOURCE" && entry.sourceUrl)
      .map((entry) => `${entry.source}: ${entry.fact}`) ?? [],
  };
  return {
    context,
    revision: row.revision,
    contentHash: createHash("sha256").update(JSON.stringify(context)).digest("hex"),
    slots: normalizeThumbnailSlots(parsePayload(row.payload)?.slots ?? []),
  };
}

export async function commitThumbnailResult(
  conn: Database.Database,
  draftId: number,
  snapshot: NonNullable<ReturnType<typeof readThumbnailGenerationSnapshot>>,
  result: SlotResult,
  signal: AbortSignal,
  assertActive?: () => void
) {
  assertActive?.();
  signal.throwIfAborted();
  const generated = result.status === "done" ? result.candidate : undefined;
  if (result.status === "done" && !generated) throw new Error("thumbnail success has no candidate");
  const staged = generated
    ? await stageThumbnail(draftId, result.key, generated.buffer, generated.contentHash)
    : undefined;
  let committed = false;
  // FULL makes the WAL commit durable before a success event is exposed.
  const synchronous = conn.pragma("synchronous", { simple: true }) as number;
  try {
    signal.throwIfAborted();
    conn.pragma("synchronous = FULL");
    const response = conn.transaction(() => {
      // Job ownership must be checked under the same write lock as the image
      // pointer, after all asynchronous staging and before installing any file.
      assertActive?.();
      signal.throwIfAborted();
      const current = readThumbnailGenerationSnapshot(conn, draftId);
      if (!current || current.contentHash !== snapshot.contentHash) {
        throw new ThumbnailConflictError("article changed during image generation; regenerate the image");
      }
      const previous = current.slots.find((slot) => slot.key === result.key);
      if (JSON.stringify(previous) !== JSON.stringify(snapshot.slots.find((slot) => slot.key === result.key))) {
        throw new ThumbnailConflictError("thumbnail changed during image generation; reload before retrying");
      }
      let candidate: StoredThumbnailCandidate | undefined;
      if (generated && staged) {
        const { buffer: _buffer, ...metadata } = generated;
        void _buffer;
        candidate = {
          ...metadata, url: thumbnailUrl(draftId, result.key, generated.contentHash),
          storageKey: staged.storageKey, sourceContentHash: snapshot.contentHash,
          sourceRevision: snapshot.revision,
        };
        staged.commit();
      }
      // Failure is an attempt outcome, not permission to erase prior provenance.
      const retained: SlotState | null = result.status === "failed" && previous?.status === "done" && previous.candidate
        ? previous
        : null;
      if (!retained) {
        const slots = normalizeThumbnailSlots(current.slots);
        slots[slots.findIndex((slot) => slot.key === result.key)] = {
          key: result.key, status: result.status, candidate, error: result.error,
        };
        conn.prepare(
          `INSERT INTO draft_thumbnails (draft_id, payload, generated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = excluded.generated_at`
        ).run(draftId, JSON.stringify({ slots, generatedAt: new Date().toISOString() }));
      }
      let revision: number | null = null;
      if (result.key === "main" && candidate) {
        revision = current.revision + 1;
        conn.prepare(
          `UPDATE drafts SET selected_thumbnail_key = 'main', revision = ?, updated_at = datetime('now') WHERE id = ?`
        ).run(revision, draftId);
        inheritDraftContentAudit(conn, draftId, current.revision, revision);
      }
      return {
        key: result.key, status: result.status, candidate: candidate ?? null, error: result.error ?? null,
        retained,
        baseRevision: revision === null ? null : revision - 1, revision,
      };
    }).immediate();
    committed = true;
    return response;
  } finally {
    if (!committed) staged?.discard();
    conn.pragma(`synchronous = ${synchronous}`);
  }
}

// 생성 상태만 정규화한다. 섹션 배치 가능 여부는 현재 본문으로 별도 판단한다.
export function normalizeThumbnailSlots(slots: SlotState[]): SlotState[] {
  return SLOT_DEFAULTS.map((defaults) => {
    const slot = slots.find((item) => item.key === defaults.key);
    if (!slot) return { key: defaults.key, status: "failed", error: "아직 생성하지 않았습니다." };
    if (slot.status === "pending") {
      return { key: slot.key, status: "failed", error: "생성이 완료되지 않았습니다. 다시 생성해 주세요." };
    }
    return slot;
  });
}

export interface ValidatedThumbnailSelection {
  ok: boolean;
  path: string | null;
  candidate: ThumbnailCandidate | null;
  error: string | null;
  upgradedLegacy: boolean;
}

export async function ensureSelectedThumbnailValid(
  conn: Database.Database,
  draftId: number,
  key: string | null
): Promise<ValidatedThumbnailSelection> {
  if (key !== "main") return invalid(key ? `unsupported thumbnail key: ${key}` : "thumbnail not selected");
  const row = conn.prepare(
    `SELECT d.title, d.body_md, d.revision, dt.payload,
            a.evidence_bundle
       FROM drafts d
       LEFT JOIN draft_thumbnails dt ON dt.draft_id = d.id
       LEFT JOIN draft_content_audits a
         ON a.draft_id = d.id AND a.draft_revision = d.revision
      WHERE d.id = ?`
  ).get(draftId) as {
    title: string;
    body_md: string | null;
    revision: number;
    payload: string | null;
    evidence_bundle: string | null;
  } | undefined;
  if (!row) return invalid("draft not found");

  const payload = parsePayload(row.payload);
  const existingSlot = payload?.slots.find((slot) => slot.key === key);
  if (existingSlot && existingSlot.status !== "done") return invalid("thumbnail generation is not successful");
  const existing = existingSlot?.candidate;
  const filePath = thumbnailCandidateFilePath(draftId, key, existing);
  let buffer: Buffer;
  try {
    buffer = await fs.readFile(filePath);
  } catch {
    return invalid("thumbnail file missing");
  }

  let validation;
  try {
    validation = await validateThumbnailBuffer(buffer, { ocr: false });
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }

  if (existing?.validation?.passed && existing.contentHash !== validation.sha256) {
    return invalid("thumbnail hash mismatch");
  }
  if (
    existing?.validation?.passed &&
    (existing.validation.width !== validation.width ||
      existing.validation.height !== validation.height ||
      existing.validation.format !== validation.format)
  ) {
    return invalid("thumbnail validation metadata mismatch");
  }

  const evidence = parseEvidenceBundle(row.evidence_bundle)?.entries.map((entry) => entry.fact) ?? [];
  const brief = existing?.brief ?? buildVisualBrief({
    title: row.title,
    keyword: null,
    category: "",
    bodyFull: row.body_md ?? "",
    evidence,
  });
  const source = validSource(existing?.source) ? existing.source : "legacy";
  const candidate: ThumbnailCandidate = {
    ...existing,
    id: existing?.id ?? `legacy-${draftId}-${key}`,
    source,
    modelTag: existing?.modelTag ?? "legacy",
    fallback: existing?.fallback,
    fallbackReason: existing?.fallbackReason,
    url: thumbnailUrl(draftId, key, validation.sha256),
    ext: "jpg",
    contentHash: validation.sha256,
    promptVersion: existing?.promptVersion ?? `${THUMBNAIL_PROMPT_VERSION}-legacy-upgrade`,
    brief,
    altText: existing?.altText ?? brief.altText,
    validation,
  };
  const upgradedLegacy = !existing?.validation?.passed || existing.url !== candidate.url;
  if (upgradedLegacy) {
    const next: CachedPayload = payload ?? { slots: [], generatedAt: new Date().toISOString() };
    const slot: SlotState = { key, status: "done", candidate };
    const index = next.slots.findIndex((item) => item.key === key);
    if (index >= 0) next.slots[index] = slot;
    else next.slots.push(slot);
    const updated = conn.prepare(
      `INSERT INTO draft_thumbnails (draft_id, payload, generated_at)
       SELECT ?, ?, datetime('now') WHERE EXISTS (
         SELECT 1 FROM drafts d LEFT JOIN draft_thumbnails dt ON dt.draft_id = d.id
         WHERE d.id = ? AND d.revision = ? AND dt.payload IS ?
       )
       ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, generated_at = datetime('now')`
    ).run(draftId, JSON.stringify(next), draftId, row.revision, row.payload);
    if (updated.changes !== 1) return invalid("thumbnail changed during validation");
  }
  return { ok: true, path: filePath, candidate, error: null, upgradedLegacy };
}

export async function verifyThumbnailSnapshot(
  filePath: string,
  expectedHash: string
): Promise<void> {
  const buffer = await fs.readFile(filePath);
  const validation = await validateThumbnailBuffer(buffer, { ocr: false });
  if (validation.sha256 !== expectedHash) throw new Error("thumbnail changed after publish planning");
}

// 발행에 실을 본문 삽화 목록.
//
// 대표 이미지(main)와 달리 삽화는 없어도 발행이 가능하므로, 파일이 없거나 검증에
// 실패한 슬롯은 조용히 건너뛴다. 반환 순서 = BODY_SLOT_ORDER (본문 배치 순서).
export async function collectBodyImages(
  conn: Database.Database,
  draftId: number
): Promise<{ path: string; alt: string; hash: string; slot: BodyImageSlot }[]> {
  const row = conn
    .prepare(`SELECT dt.payload, d.body_md FROM drafts d
      JOIN draft_thumbnails dt ON dt.draft_id = d.id WHERE d.id = ?`)
    .get(draftId) as { payload: string | null; body_md: string | null } | undefined;
  const payload = parsePayload(row?.payload ?? null);
  if (!payload) return [];

  const indexes = getBodyImageSectionIndexes(extractArticleSections(row?.body_md ?? "").length);
  const images: { path: string; alt: string; hash: string; slot: BodyImageSlot }[] = [];
  for (const key of BODY_SLOT_ORDER) {
    if (key === "main" || indexes[key] === null) continue;
    const slot = payload.slots.find((item) => item.key === key);
    if (slot?.status !== "done" || !slot.candidate?.altText?.trim()) continue;
    const filePath = thumbnailCandidateFilePath(draftId, key, slot.candidate);
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch {
      continue; // 파일 유실 — 삽화는 필수가 아니므로 건너뛴다.
    }
    try {
      const validation = await validateThumbnailBuffer(buffer, { ocr: false });
      if (slot.candidate.contentHash && slot.candidate.contentHash !== validation.sha256) continue;
      images.push({ path: filePath, alt: slot.candidate.altText, hash: validation.sha256, slot: key });
    } catch {
      continue; // 검증 실패 — 대표 이미지만으로 발행한다.
    }
  }
  return images;
}

export async function cleanupThumbnailState(conn: Database.Database): Promise<{
  clearedSelections: number;
  removedOrphanDirs: number;
  removedTempFiles: number;
}> {
  let clearedSelections = 0;
  const selected = conn.prepare(
    "SELECT id, revision, selected_thumbnail_key FROM drafts WHERE selected_thumbnail_key IS NOT NULL"
  ).all() as Array<{ id: number; revision: number; selected_thumbnail_key: string }>;
  for (const draft of selected) {
    const cached = conn.prepare("SELECT payload FROM draft_thumbnails WHERE draft_id = ?").get(draft.id) as
      { payload: string } | undefined;
    const candidate = parsePayload(cached?.payload ?? null)?.slots.find((slot) => slot.key === "main")?.candidate;
    const exists = draft.selected_thumbnail_key === "main" && await fs.access(
      thumbnailCandidateFilePath(draft.id, "main", candidate)
    ).then(() => true, () => false);
    if (exists) continue;
    conn.transaction(() => {
      const updated = conn.prepare(
        `UPDATE drafts SET selected_thumbnail_key = NULL, revision = revision + 1,
                updated_at = datetime('now')
         WHERE id = ? AND revision = ? AND selected_thumbnail_key = ?`
      ).run(draft.id, draft.revision, draft.selected_thumbnail_key);
      if (updated.changes === 1) {
        inheritDraftContentAudit(conn, draft.id, draft.revision, draft.revision + 1);
        conn.prepare("DELETE FROM draft_thumbnails WHERE draft_id = ?").run(draft.id);
        clearedSelections++;
      }
    })();
  }

  let removedOrphanDirs = 0;
  let removedTempFiles = 0;
  const root = thumbnailRootDir();
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const entryPath = `${root}/${entry.name}`;
    if (entry.isDirectory() && /^\d+$/.test(entry.name)) {
      const draftId = Number(entry.name);
      const exists = conn.prepare("SELECT 1 FROM drafts WHERE id = ?").get(draftId);
      if (!exists) {
        await fs.rm(entryPath, { recursive: true, force: true });
        removedOrphanDirs++;
        continue;
      }
      const files = await fs.readdir(entryPath, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".tmp")) continue;
        const tempPath = `${entryPath}/${file.name}`;
        const stat = await fs.stat(tempPath).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > 60 * 60 * 1000) {
          await fs.rm(tempPath, { force: true });
          removedTempFiles++;
        }
      }
    }
  }
  return { clearedSelections, removedOrphanDirs, removedTempFiles };
}

function parsePayload(value: string | null): CachedPayload | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as CachedPayload;
    return Array.isArray(parsed.slots) ? parsed : null;
  } catch {
    return null;
  }
}

function validSource(value: unknown): value is ThumbSource {
  return (
    value === "azure-openai-1.5" ||
    value === "azure-openai-2" ||
    value === "azure-openai-2.5" ||
    value === "legacy"
  );
}

function invalid(error: string): ValidatedThumbnailSelection {
  return { ok: false, path: null, candidate: null, error, upgradedLegacy: false };
}
