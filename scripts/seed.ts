import "../envConfig";

import { db } from "../src/lib/db";

interface Seed {
  title: string;
  keyword: string;
  category: string;
  difficulty: 1 | 2 | 3;
}

const SEEDS: Seed[] = [
  // AI & LLM / Claude · Anthropic
  { title: "Claude Code 처음 설치하는 법 — 맥/윈도우 단계별 가이드", keyword: "claude code 설치", category: "AI & LLM/Claude · Anthropic", difficulty: 1 },
  { title: "Claude Sonnet 4.6 vs GPT-5 실제 코딩 대결 — 5개 작업 비교", keyword: "claude vs gpt 코딩", category: "AI & LLM/Claude · Anthropic", difficulty: 2 },
  { title: "Claude API 프롬프트 캐싱으로 비용 90% 줄인 실제 사례", keyword: "claude 프롬프트 캐싱", category: "AI & LLM/Claude · Anthropic", difficulty: 3 },
  { title: "Claude Code Skills 기능 활용법 — 직접 만든 5가지 스킬", keyword: "claude code skills", category: "AI & LLM/Claude · Anthropic", difficulty: 2 },
  { title: "Anthropic 가격 정책 완벽 정리 — 2026년 최신", keyword: "anthropic 가격", category: "AI & LLM/Claude · Anthropic", difficulty: 1 },
  { title: "Claude Projects vs ChatGPT Projects 차이점 한눈에 비교", keyword: "claude projects 비교", category: "AI & LLM/Claude · Anthropic", difficulty: 1 },
  { title: "Claude로 PDF 요약하는 5가지 방법 — 무료 vs 유료", keyword: "claude pdf 요약", category: "AI & LLM/Claude · Anthropic", difficulty: 2 },
  { title: "Claude Memory 기능 사용법 — 대화 초기화 없이 컨텍스트 유지", keyword: "claude memory", category: "AI & LLM/Claude · Anthropic", difficulty: 2 },

  // AI & LLM / ChatGPT · OpenAI
  { title: "ChatGPT 무료 vs Plus vs Team 차이 — 어떤 플랜이 나에게 맞을까", keyword: "chatgpt 요금제 비교", category: "AI & LLM/ChatGPT · OpenAI", difficulty: 1 },
  { title: "ChatGPT GPTs 직접 만들기 — 비개발자도 할 수 있는 5단계", keyword: "chatgpt gpts 만들기", category: "AI & LLM/ChatGPT · OpenAI", difficulty: 1 },
  { title: "OpenAI API 가격 한눈에 정리 — 모델별 비용 비교", keyword: "openai api 가격", category: "AI & LLM/ChatGPT · OpenAI", difficulty: 2 },

  // 프롬프트 엔지니어링
  { title: "프롬프트 잘 쓰는 사람이 하는 5가지 습관", keyword: "프롬프트 잘 쓰는 법", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 1 },
  { title: "XML 태그로 프롬프트 정확도 30% 올리는 법", keyword: "xml 프롬프트", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 2 },
  { title: "Few-shot 프롬프트 작성법 — 한국어 예시 10개", keyword: "few-shot 프롬프트", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 2 },
  { title: "Chain of Thought 프롬프트 한국어 템플릿 모음", keyword: "chain of thought 프롬프트", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 2 },
  { title: "이미지 생성 프롬프트 작성법 — Midjourney·DALL-E 공통 패턴", keyword: "이미지 생성 프롬프트", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 1 },
  { title: "안 먹히는 프롬프트의 10가지 흔한 실수", keyword: "프롬프트 실수", category: "AI & LLM/프롬프트 엔지니어링", difficulty: 1 },

  // AI 도구 리뷰
  { title: "Cursor vs Claude Code vs Windsurf 솔직 비교 — 한 달 후기", keyword: "cursor claude code 비교", category: "AI & LLM/AI 도구 리뷰", difficulty: 2 },
  { title: "Notion AI 무료 vs 유료 차이 — 정말 돈 낼 가치 있나?", keyword: "notion ai 가격", category: "AI & LLM/AI 도구 리뷰", difficulty: 1 },
  { title: "한국어 잘하는 AI 음성 클론 도구 5선 (가격 비교)", keyword: "ai 음성 클론 한국어", category: "AI & LLM/AI 도구 리뷰", difficulty: 2 },
  { title: "Perplexity vs ChatGPT Search 비교 — 검색은 누가 정확?", keyword: "perplexity 비교", category: "AI & LLM/AI 도구 리뷰", difficulty: 1 },
  { title: "무료 AI 이미지 생성 도구 7개 — 실제 결과물 비교", keyword: "무료 ai 이미지 생성", category: "AI & LLM/AI 도구 리뷰", difficulty: 1 },
  { title: "NotebookLM 한국어 사용법 — 논문 요약·팟캐스트 만들기", keyword: "notebooklm 한국어", category: "AI & LLM/AI 도구 리뷰", difficulty: 2 },

  // AI 활용 사례
  { title: "ChatGPT로 엑셀 함수 만들기 — VLOOKUP·SUMIF 자동 생성", keyword: "chatgpt 엑셀 함수", category: "AI & LLM/AI 활용 사례", difficulty: 1 },
  { title: "AI로 이력서 첨삭받는 법 — 실제 합격한 프롬프트 공개", keyword: "ai 이력서 첨삭", category: "AI & LLM/AI 활용 사례", difficulty: 1 },
  { title: "AI로 영어 회화 연습하기 — 무료로 원어민처럼 쓰는 법", keyword: "ai 영어 회화", category: "AI & LLM/AI 활용 사례", difficulty: 1 },
  { title: "Claude로 책 한 권 빠르게 읽는 법 — 요약·질문·토론 프롬프트", keyword: "claude 책 요약", category: "AI & LLM/AI 활용 사례", difficulty: 2 },
  { title: "AI로 블로그 글 쓰기 — 애드센스 친화적으로 쓰는 노하우", keyword: "ai 블로그 글쓰기", category: "AI & LLM/AI 활용 사례", difficulty: 2 },
  { title: "AI로 PPT 자동 생성하는 도구 비교 — Gamma vs Tome vs Beautiful", keyword: "ai ppt 생성", category: "AI & LLM/AI 활용 사례", difficulty: 1 },

  // 개발 환경
  { title: "VS Code에 Claude Code 통합하는 법 — 단축키 설정까지", keyword: "vscode claude code", category: "개발 & 기술/개발 환경", difficulty: 2 },
  { title: "맥북에서 AI 코딩 환경 세팅 — uv·pyenv·Claude Code", keyword: "맥북 ai 코딩 환경", category: "개발 & 기술/개발 환경", difficulty: 2 },
  { title: "GitHub Copilot vs Claude Code 누가 더 잘 짜나? — 실측", keyword: "copilot claude code 비교", category: "개발 & 기술/개발 환경", difficulty: 2 },
  { title: "iTerm2 + Claude Code 조합으로 생산성 2배 만들기", keyword: "iterm claude code", category: "개발 & 기술/개발 환경", difficulty: 2 },
];

function main() {
  const conn = db();
  const existing = conn.prepare("SELECT COUNT(*) as c FROM topics").get() as { c: number };
  if (existing.c > 0) {
    console.log(`topics 테이블에 ${existing.c}개 행이 이미 있음. 시드 스킵.`);
    return;
  }

  const insert = conn.prepare(
    "INSERT INTO topics (title, keyword, category, difficulty, status, sort_order) VALUES (?, ?, ?, ?, 'queued', ?)"
  );

  const tx = conn.transaction((rows: Seed[]) => {
    rows.forEach((row, i) => {
      insert.run(row.title, row.keyword, row.category, row.difficulty, i);
    });
  });

  tx(SEEDS);
  console.log(`시드 ${SEEDS.length}개 입력 완료.`);
}

main();
