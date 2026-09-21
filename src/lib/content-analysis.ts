import type { TopicRow } from "./topic-types";
import { topicFreshnessPenalty } from "./topic-suggestion-policy";

export interface LinkCandidate {
  title: string;
  url: string | null;
  anchorText?: string;
  reason: string;
}

export interface LinkSourceRow {
  title: string;
  category: string;
  keyword: string | null;
  tistory_url: string | null;
}

const GENERIC_LINK_WORDS = new Set(
  "ai llm 도구 방법 정리 추천 가이드 입문 초보 초보자 사용 사용법 활용 활용법 설정 설치 비교 차이 가격 비용 요금 요금제 무료 유료 최신 업데이트 출시 해결 오류 에러 안내 소개 알아보기 총정리 완벽 핵심 기본 기초 실전 한눈 체크리스트 개발 기술 모델 인공지능 생성형 자동화 code tool tools guide how to the a an and for with in of vs".split(" ")
);

function linkTopicWords(text: string): string[] {
  const words = text.normalize("NFC").toLowerCase().match(/[a-z0-9]+(?:[.-][a-z0-9]+)*(?:\+\+|#)?|[가-힣]+/g) ?? [];
  return [...new Set(words.flatMap((word) => {
    const variants = [word];
    const suffix = word.match(/(에서|으로|에게|까지|부터|처럼|보다|을|를|은|는|이|가|에|와|과|로|의|도)$/)?.[0];
    if (suffix === word) return []; // Standalone particles split from Latin product names.
    const stem = suffix ? word.slice(0, -suffix.length) : "";
    if (suffix && /^[가-힣]{2,}$/.test(stem)) {
      // Keep names intact; particle variants need valid endings (final ㄹ = 8 takes 로).
      const batchim = (stem.charCodeAt(stem.length - 1) - 0xac00) % 28;
      const compatible = /^(을|은|이|과)$/.test(suffix) ? batchim !== 0
        : /^(를|는|가|와)$/.test(suffix) ? batchim === 0
        : suffix === "으로" ? batchim !== 0 && batchim !== 8
        : suffix === "로" ? batchim === 0 || batchim === 8
        : true;
      if (compatible) variants.push(stem);
    }
    if (variants.some((variant) => GENERIC_LINK_WORDS.has(variant.replace(/(하기|하는)$/, "")))) return [];
    return variants;
  }).filter((word) => word.length >= 2 && !/^\d+$/.test(word)))];
}

// Pure URL validation: ownership is checked by the server-side source lookup.
export function normalizedLinkUrl(value: string | null): string | null {
  if (!value || !/^https?:\/\//i.test(value) || /[\s\\<>]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    url.hash = "";
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.href;
  } catch {
    return null;
  }
}

// Ignore generated recommendations when measuring the article's own subject.
export function stripRelatedPostsSection(bodyMd: string): string {
  const kept: string[] = [];
  let fence: { marker: string; length: number } | null = null;
  let skipping = false;
  for (const line of bodyMd.match(/[^\n]*(?:\n|$)/g) ?? []) {
    const text = line.replace(/\r?\n$/, "");
    const marker = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      // Shorter runs, the other marker, and runs with info text cannot close a fence.
      if (marker && marker[1][0] === fence.marker && marker[1].length >= fence.length && /^[\t ]*$/.test(marker[2])) {
        fence = null;
      }
    } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = { marker: marker[1][0], length: marker[1].length };
    } else {
      const heading = text.match(/^ {0,3}(#{1,2})(?:[\t ]+(.*))?$/);
      if (heading) {
        const title = (heading[2] ?? "").replace(/[\t ]+#+[\t ]*$/, "").trim();
        skipping = heading[1] === "##" && title === "함께 보면 좋은 글";
      }
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("");
}

// Category only breaks ties after substantive topic overlap has been established.
export function rankLinkCandidates(
  targetText: string,
  targetCategory: string,
  rows: LinkSourceRow[],
  limit = 5
): LinkCandidate[] {
  const targetWords = new Set(linkTopicWords(targetText));
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  return rows
    .map((row) => {
      const overlap = linkTopicWords(`${row.title} ${row.keyword ?? ""}`).filter((word) => targetWords.has(word));
      const sameCategory = row.category === targetCategory;
      return {
        row, url: normalizedLinkUrl(row.tistory_url), score: overlap.length, sameCategory,
        reason: `주제 일치: ${overlap.join(", ")}${sameCategory ? " · 같은 카테고리" : ""}`,
      };
    })
    .filter((item) => item.score > 0 && item.url && item.row.title?.trim())
    .sort((a, b) => b.score - a.score || Number(b.sameCategory) - Number(a.sameCategory))
    .filter((item) => {
      const title = item.row.title.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
      if (seenUrls.has(item.url!) || seenTitles.has(title)) return false;
      seenUrls.add(item.url!);
      seenTitles.add(title);
      return true;
    })
    .slice(0, Math.max(0, limit))
    .map((item) => ({
      title: item.row.title,
      url: item.url,
      anchorText: item.row.title,
      reason: item.reason,
    }));
}

export function titleWords(title: string): string[] {
  return title
    .split(/[\s,·:()\[\]-]+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 3)
    .slice(0, 8);
}

export function splitTags(tags: string): string[] {
  return tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export function topicPriority(
  topic: Pick<
    TopicRow,
    | "status"
    | "difficulty"
    | "keyword"
    | "title"
    | "opportunity_type"
    | "opportunity_score"
    | "opportunity_signals"
    | "competition_difficulty"
    | "expires_at"
  >
): number {
  const freshnessPenalty = topic.status === "queued" ? topicFreshnessPenalty(topic.expires_at) : 0;
  if (freshnessPenalty <= -1000) return freshnessPenalty;
  let score = 0;
  if (topic.status === "review") score += 130;
  if (topic.status === "thumbnailing") score += 115;
  if (topic.status === "drafting") score += 105;
  if (topic.status === "queued") score += 25;
  if (topic.keyword) score += 10;
  score += Math.max(0, 4 - topic.difficulty) * 5;
  if (/최신|출시|업데이트|비교|가격|설치|사용법/i.test(topic.title)) score += 10;
  if (topic.opportunity_score != null) score += Math.round(topic.opportunity_score / 5);
  if (topic.opportunity_type === "gsc_expand") score += 8;
  if (topic.opportunity_type === "longtail_problem") score += 6;
  if (topic.opportunity_type === "comparison_money") score += 6;
  if (topic.opportunity_type === "trend_fast") score += 4;
  if (topic.competition_difficulty === "easy") score += 8;
  if (topic.competition_difficulty === "medium") score += 3;
  if (topic.competition_difficulty === "hard") score -= 8;
  const signals = parseOpportunitySignals(topic.opportunity_signals);
  if (signals.includes("gsc:query-page")) score += 8;
  else if (signals.includes("gsc")) score += 5;
  if (signals.includes("derived:longtail")) score += 4;
  if (signals.includes("serp:easy")) score += 5;
  if (signals.includes("serp:hard")) score -= 5;
  return score + freshnessPenalty;
}

function parseOpportunitySignals(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return value.split(",").map((item) => item.trim()).filter(Boolean);
  }
}

export function topicPriorityLabel(score: number): string {
  if (score >= 70) return "오늘 처리";
  if (score >= 45) return "이번 주";
  return "후보";
}
