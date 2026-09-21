import { mdToHtml } from "./markdown";
import { contentQualityChecks } from "./content-quality";
import { insertToc } from "./article-enhance";
import { composePublishMarkdown } from "./content-policy";
import { getReadyBodyImageSlots, insertArticleAdBlock, insertArticleImages, previewImageBlock } from "./article-layout";
import type { SlotState } from "./thumbnails-types";
import { escapeHtml } from "./utils";

// 발행용 HTML 빌드 — 발행(run)·계획(plan)·검수 프리뷰가 모두 이 함수를 쓴다.
//
// meta_description을 본문 첫 문단으로 삽입하는 이유:
// 티스토리는 글별 메타 설명 입력란이 없고 본문 앞부분을 잘라 검색 스니펫으로 쓴다
// (실측: 단어 중간 절단 "…됩.." 노출). 정책 범위의 완결된 요약을 첫 문단으로
// 넣으면 그 문장이 그대로 스니펫·og:description이 되고, AEO의 '첫 문장 즉답'도 충족된다.
// 원래 리드(후킹 문단)는 둘째 문단으로 이어진다. 이미지는 첫 문단(요약) 다음에 삽입됨.
export function buildPublishHtml(bodyMd: string | null, metaDescription: string | null): string {
  const md = composePublishMarkdown(bodyMd, metaDescription).markdown;
  // 목차는 콘텐츠의 일부이므로 여기서 삽입 — 검수 프리뷰에도 그대로 보인다.
  // (광고 삽입은 script 태그 게이트 통과 '후' publish run에서만 수행)
  // Protect fenced examples (including ~~~ and longer fences) from heading parsing.
  // The simple renderer also interpolates language into a class, so restrict it.
  let tokenPrefix = "ARTICLEFENCE";
  while (md.includes(tokenPrefix)) tokenPrefix += "X";
  const lines: string[] = [];
  const blocks: string[] = [];
  let fence: { character: string; length: number; language: string; lines: string[] } | null = null;
  const finishFence = () => {
    if (!fence) return;
    const token = `${tokenPrefix}${blocks.length}END`;
    const body = fence.lines.join("\n");
    const language = fence.language.replace(/[^\w+-]/g, "");
    const containsBacktickFence = /^\s*```/m.test(body);
    let block = mdToHtml(`\`\`\`${language}\n${containsBacktickFence ? token : body}\n\`\`\``);
    if (containsBacktickFence) block = block.replace(token, () => escapeHtml(body));
    blocks.push(block);
    lines.push("", token, "");
    fence = null;
  };
  for (const line of md.split(/\r?\n/)) {
    const delimiter = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.character && delimiter[1].length >= fence.length && !delimiter[2].trim()) finishFence();
      else fence.lines.push(line);
    } else if (delimiter) {
      fence = { character: delimiter[1][0], length: delimiter[1].length, language: delimiter[2].trim(), lines: [] };
    } else lines.push(line);
  }
  finishFence();
  let html = mdToHtml(lines.join("\n"));
  blocks.forEach((block, index) => { html = html.replace(`<p>${tokenPrefix}${index}END</p>`, () => block); });
  return insertToc(html);
}

export function buildPublishPreviewHtml(
  bodyMd: string | null,
  metaDescription: string | null,
  options: { slots: readonly SlotState[]; selectedThumbnailKey: string | null; adsenseEnabled: boolean }
): string {
  let html = buildPublishHtml(bodyMd, metaDescription);
  if (options.adsenseEnabled) {
    html = insertArticleAdBlock(html, '<div data-article-ad="placeholder" style="border:1px dashed #94a3b8;padding:18px;text-align:center;font-size:12px;color:#64748b;margin:20px 0">광고 자리 · 실제 광고는 발행 후 표시될 수 있습니다</div>');
  }
  const main = options.selectedThumbnailKey === "main"
    ? options.slots.find((slot) => slot.key === "main" && slot.status === "done")?.candidate : undefined;
  return insertArticleImages(
    html,
    main ? previewImageBlock(main.url, main.altText ?? "", "main") : "",
    getReadyBodyImageSlots(options.slots).map((slot) => ({
      slot: slot.key,
      html: previewImageBlock(slot.candidate.url, slot.candidate.altText, slot.key),
    }))
  );
}

export interface PublishPlanDraftInput {
  title: string;
  body_md: string | null;
  tags: string | null;
  meta_description: string | null;
  keyword: string | null;
  selected_thumbnail_key: string | null;
  tistory_category: string | null;
  content_policy_version?: string | null;
  evidence_bundle?: string | null;
  collection_errors?: string | null;
  quality_state?: string | null;
  thumbnail_validation?: { ok: boolean; error?: string | null };
}

export type PublishPlanCheckLevel = "ok" | "warn" | "block";

export interface PublishPlanCheck {
  area: "thumbnail" | "html" | "tags" | "category" | "title" | "lead" | "structure" | "body" | "links" | "evidence";
  label: string;
  level: PublishPlanCheckLevel;
  detail: string;
}

export function publishPlanIssues(input: PublishPlanDraftInput): string[] {
  return publishPlanChecks(input)
    .filter((check) => check.level !== "ok")
    .map(formatIssue)
    .slice(0, 8);
}

// 발행을 물리적으로 불가능하게 만드는 기계적 필수조건만 — 대표 이미지 없음,
// 카테고리 미지정, 제목·본문 없음, script 태그 포함. 품질·편집 평가(quality_state, 키워드, 구조,
// 본문 길이, AI 시그니처, safety 등)는 발행을 막지 않고 경고로만 남긴다. 품질은
// 생성 시점에서 책임진다.
export function publishHardBlocks(checks: PublishPlanCheck[]): PublishPlanCheck[] {
  return checks.filter(
    (check) =>
      check.level === "block" &&
      (check.area === "thumbnail" ||
        check.area === "category" ||
        (check.area === "title" && check.label === "제목 없음") ||
        (check.area === "body" && check.label === "본문 없음") ||
        (check.area === "html" && check.detail.includes("script")))
  );
}

export function publishPlanChecks(input: PublishPlanDraftInput): PublishPlanCheck[] {
  const checks: PublishPlanCheck[] = [];
  if (!input.title.trim()) checks.push({ area: "title", label: "제목 없음", level: "block", detail: "발행할 제목이 없습니다." });
  if (!input.body_md?.trim()) checks.push({ area: "body", label: "본문 없음", level: "block", detail: "발행할 본문이 없습니다." });
  const tags = splitTags(input.tags ?? "");
  const html = buildPublishHtml(input.body_md, input.meta_description);
  checks.push({
    area: "thumbnail",
    label: "대표 이미지",
    level: input.selected_thumbnail_key && input.thumbnail_validation?.ok !== false ? "ok" : "block",
    detail: !input.selected_thumbnail_key
      ? "대표 이미지 없음"
      : input.thumbnail_validation?.ok === false
        ? input.thumbnail_validation.error ?? "대표 이미지 검증 실패"
        : "선택됨",
  });
  checks.push({
    area: "category",
    label: "티스토리 카테고리",
    level: input.tistory_category ? "ok" : "block",
    detail: input.tistory_category ? input.tistory_category : "미지정",
  });
  checks.push({
    area: "html",
    label: "HTML 변환",
    level: html.includes("<script") ? "block" : html.length >= 1000 ? "ok" : "warn",
    detail: `${html.length.toLocaleString()}자${html.includes("<script") ? " · script 태그 포함" : ""}`,
  });
  checks.push({
    area: "tags",
    label: "태그",
    level: tags.length >= 4 && tags.length <= 6 ? "ok" : "warn",
    detail: `${tags.length}개`,
  });
  checks.push(...contentQualityChecks(input));
  return dedupeChecks(checks);
}

function splitTags(tags: string): string[] {
  return tags.split(",").map((tag) => tag.trim()).filter(Boolean);
}

function dedupeChecks(checks: PublishPlanCheck[]): PublishPlanCheck[] {
  const seen = new Set<string>();
  return checks.filter((check) => {
    const key = `${check.area}:${check.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatIssue(check: PublishPlanCheck): string {
  if (check.area === "thumbnail" && check.level === "block") return "대표 이미지 없음";
  if (check.area === "category" && check.level === "block") return "티스토리 카테고리 미지정";
  return `${check.label}: ${check.detail}`;
}
