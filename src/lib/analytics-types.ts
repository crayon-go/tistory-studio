export interface StrategyBucket {
  key: string;
  posts: number;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}

export interface StrategyPerformance {
  totalPosts: number;
  matchedPosts: number;
  eligiblePosts: number;
  eligibleImpressions: number;
  attributionCoverage: number;
  totals: StrategyBucket;
  byType: StrategyBucket[];
  bySignal: StrategyBucket[];
  byCompetition: StrategyBucket[];
  feedback?: {
    eligible: boolean;
    suppressionReason: string | null;
    eligiblePosts: number;
    eligibleImpressions: number;
    attributionCoverage: number;
  };
}
