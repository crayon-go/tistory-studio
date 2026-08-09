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

// 발행된 글들 중 대상 텍스트(제목+키워드+본문 등)와 관련 높은 순으로 내부 링크 후보를 뽑는다.
// 점수: 같은 카테고리 +4, 후보 키워드가 대상 텍스트에 등장 +6, 후보 제목 단어 일치 +1씩.
export function rankLinkCandidates(
  targetText: string,
  targetCategory: string,
  rows: LinkSourceRow[],
  limit = 5
): LinkCandidate[] {
  const text = targetText.toLowerCase();
  return rows
    .map((row) => {
      let score = 0;
      const reasons: string[] = [];
      if (row.category === targetCategory) {
        score += 4;
        reasons.push("같은 카테고리");
      }
      if (row.keyword && text.includes(row.keyword.toLowerCase())) {
        score += 6;
        reasons.push(`본문에 '${row.keyword}' 언급`);
      }
      for (const word of titleWords(row.title)) {
        if (text.includes(word.toLowerCase())) score += 1;
      }
      return { row, score, reason: reasons.join(" · ") || "주제 유사" };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => ({
      title: item.row.title,
      url: item.row.tistory_url,
      anchorText: item.row.keyword || item.row.title,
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
  if (/2026|최신|출시|업데이트|비교|가격|설치|사용법/i.test(topic.title)) score += 10;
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
