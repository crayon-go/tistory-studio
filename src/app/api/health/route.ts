import { NextResponse } from "next/server";
import { isAuthorized as gscIsAuthorized, oauthClient } from "@/lib/gsc";
import { google } from "googleapis";
import { anthropic, DRAFT_MODEL_ID } from "@/lib/anthropic";
import { runModelRequest } from "@/lib/model-request";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "@/lib/db";
import { userAgentTag } from "@/lib/brand";
import { verifyTistorySession } from "@/lib/tistory-session";
import { PRIMARY_IMAGE_MODEL } from "@/lib/thumbnails-types";

export const maxDuration = 30;

type Status = "ok" | "warn" | "down" | "off";

interface ServiceHealth {
  id: string;
  label: string;
  status: Status;
  detail: string; // 사용자에게 보여줄 한 줄
  latencyMs?: number;
}

interface HealthResponse {
  fetchedAt: string;
  services: ServiceHealth[];
}

let cachedHealth: { value: HealthResponse; expiresAt: number } | null = null;

const TIMEOUT = 5000;

async function timed<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T; ms: number } | { ok: false; err: string; status?: number; ms: number }> {
  const start = Date.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Date.now() - start };
  } catch (e) {
    const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : undefined;
    return { ok: false, err: e instanceof Error ? e.message : String(e), status, ms: Date.now() - start };
  }
}

async function checkBedrock(signal: AbortSignal): Promise<ServiceHealth> {
  const region = process.env.BEDROCK_REGION ?? process.env.AWS_REGION;
  const apiKey = process.env.AWS_BEARER_TOKEN_BEDROCK ?? process.env.BEDROCK_API_KEY;
  if (!apiKey) {
    return {
      id: "bedrock",
      label: "AWS Bedrock",
      status: "off",
      detail: "Bedrock API 키 미설정 (AWS_BEARER_TOKEN_BEDROCK)",
    };
  }
  if (!region) {
    return { id: "bedrock", label: "AWS Bedrock", status: "off", detail: "AWS_REGION 미설정" };
  }
  // API 키 인증이라 STS가 없음 — 최소 토큰(max_tokens:1) 호출로 키·모델 접근을 직접 검증.
  // thinking을 disabled로 끄지 않는다 — Opus 5.5는 400("thinking.type.disabled is not supported")으로 거절한다
  // (2026-09-25 실측). effort low면 "ping"에 추론 토큰 0으로 1초대에 끝난다.
  const result = await timed(() => runModelRequest((requestSignal) => anthropic().messages.create(
    {
      model: DRAFT_MODEL_ID,
      max_tokens: 1,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "ping" }],
    },
    { timeout: TIMEOUT, signal: requestSignal, maxRetries: 0 }
  ), { signal, timeoutMs: TIMEOUT, maxRetries: 0 }));
  if (result.ok) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "ok",
      detail: `정상 (${result.ms}ms)`,
      latencyMs: result.ms,
    };
  }
  const err = result.err.toLowerCase();
  // 조직 SCP explicit deny — 키는 유효하지만 이 모델 ID 호출이 정책에서 막힌 경우.
  // "API 키 확인"으로 안내하면 사용자가 헛수고한다(2026-09-19 실측). 모델 ID 교체가 답.
  if (err.includes("service control policy") || err.includes("not authorized to perform")) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "down",
      detail: `모델 호출이 조직 정책(SCP)에서 차단됨 — BEDROCK_MODEL_ID를 애플리케이션 추론 프로파일 ARN으로 교체 (현재: ${DRAFT_MODEL_ID.slice(0, 60)})`,
      latencyMs: result.ms,
    };
  }
  // 키 판정은 HTTP 상태로만 한다. 본문 키워드("invalid", "token")로 추측하면
  // 400 invalid_request_error(요청 파라미터 문제)까지 키 실패로 오진한다(2026-09-25 실측).
  if (result.status === 401 || result.status === 403) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "down",
      detail: "API 키 인증 실패 — .env.local의 AWS_BEARER_TOKEN_BEDROCK 값 확인 후 dev 서버 재시작",
      latencyMs: result.ms,
    };
  }
  if (result.status === 400) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "down",
      detail: `키는 유효하지만 모델이 요청을 거절함 — ${result.err.slice(0, 140)}`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "bedrock",
    label: "AWS Bedrock (API 키)",
    status: "down",
    detail: result.err.slice(0, 120),
    latencyMs: result.ms,
  };
}

async function checkGsc(): Promise<ServiceHealth> {
  if (!gscIsAuthorized()) {
    return {
      id: "gsc",
      label: "Search Console",
      status: "off",
      detail: "OAuth 미연결 — /analytics에서 연결",
    };
  }
  const result = await timed(async () => {
    const auth = oauthClient();
    const sc = google.searchconsole({ version: "v1", auth });
    return await Promise.race([
      sc.sites.list(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), TIMEOUT)),
    ]);
  });
  if (result.ok) {
    return {
      id: "gsc",
      label: "Search Console",
      status: "ok",
      detail: `정상 (${result.ms}ms)`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "gsc",
    label: "Search Console",
    status: "down",
    detail: result.err.slice(0, 100),
    latencyMs: result.ms,
  };
}

async function checkNaver(): Promise<ServiceHealth> {
  const id = process.env.NAVER_CLIENT_ID;
  const secret = process.env.NAVER_CLIENT_SECRET;
  if (!id || !secret) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "off",
      detail: "API 키 미설정",
    };
  }
  // 데이터랩 검색트렌드 API에 짧은 쿼리. 살아있으면 200 OK.
  const today = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
  const result = await timed(async () => {
    return await fetch("https://openapi.naver.com/v1/datalab/search", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Naver-Client-Id": id,
        "X-Naver-Client-Secret": secret,
      },
      body: JSON.stringify({
        startDate: start,
        endDate: today,
        timeUnit: "week",
        keywordGroups: [{ groupName: "헬스체크", keywords: ["AI"] }],
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  });
  if (!result.ok) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id: "naver",
      label: "네이버 데이터랩",
      status: "down",
      detail: `HTTP ${result.value.status}`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "naver",
    label: "네이버 데이터랩",
    status: "ok",
    detail: `정상 (${result.ms}ms)`,
    latencyMs: result.ms,
  };
}

async function checkGoogleTrends(): Promise<ServiceHealth> {
  // 공식 트렌드 RSS — trends.ts의 fetchGoogleTrends와 동일 엔드포인트.
  const result = await timed(async () => {
    const res = await fetch("https://trends.google.com/trending/rss?geo=KR", {
      signal: AbortSignal.timeout(TIMEOUT),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  });
  if (result.ok) {
    return {
      id: "google-trends",
      label: "Google Trends",
      status: "ok",
      detail: `정상 (${result.ms}ms)`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "google-trends",
    label: "Google Trends",
    status: "warn",
    detail: "트렌드 RSS 응답 없음 — 추천 시 다른 소스로 폴백",
    latencyMs: result.ms,
  };
}

async function checkAzureOpenAI(): Promise<ServiceHealth> {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  // 기본 생성 모델(gpt-image-2.5) 배포명을 확인한다. thumbnails.ts의 azureDeploymentFor("2.5")와 동일 규칙.
  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT_25 ?? PRIMARY_IMAGE_MODEL;
  if (!endpoint || !key) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "off",
      detail: "환경변수 미설정",
    };
  }
  // 가벼운 헬스체크: 모델 목록 호출. v1 호환(/openai/v1)이면 /models, classic이면 /openai/models.
  const ep = endpoint.replace(/\/$/, "");
  const isV1 = /\/openai\/v1$/.test(ep);
  const url = isV1
    ? `${ep}/models`
    : `${ep}/openai/models?api-version=2024-10-21`;
  const result = await timed(async () => {
    return await fetch(url, {
      headers: { "api-key": key },
      signal: AbortSignal.timeout(TIMEOUT),
    });
  });
  if (!result.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (result.value.status === 401 || result.value.status === 403) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: `인증 실패 (${result.value.status}) — API 키 확인 필요`,
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "warn",
      detail: `HTTP ${result.value.status}`,
      latencyMs: result.ms,
    };
  }
  // 응답에서 배포한 모델이 실제로 있는지 검증 (선택 사항)
  try {
    const data = (await result.value.json()) as { data?: { id?: string }[] };
    const ids = (data.data ?? []).map((m) => m.id ?? "");
    const has = ids.some((id) => id.includes(deployment.replace(/[-_]/g, "")) || id === deployment);
    if (!has && ids.length > 0) {
      return {
        id: "azure-openai",
        label: "Azure OpenAI",
        status: "warn",
        detail: `연결 OK이지만 '${deployment}' 모델을 못 찾음. 배포명 확인 필요`,
        latencyMs: result.ms,
      };
    }
  } catch {
    // JSON 파싱 실패는 무시 — 200이면 정상으로 간주
  }
  return {
    id: "azure-openai",
    label: "Azure OpenAI",
    status: "ok",
    detail: `정상 (${result.ms}ms) — ${deployment}`,
    latencyMs: result.ms,
  };
}

// 세션은 파일 존재·나이가 아니라 서버 응답으로 판정한다. 파일만 보면
// "파일 있음 = 정상"이라 실제 만료를 못 잡고, 반대로 나이만 보면 멀쩡한 세션에
// 재로그인을 권해 사용자가 헛수고한다(2026-07-31 실측 사고).
async function checkTistory(): Promise<ServiceHealth> {
  const sessionFile = path.join(dataDir(), "tistory-session.json");
  if (!fs.existsSync(sessionFile)) {
    return {
      id: "tistory",
      label: "Tistory",
      status: "down",
      detail: "로그인 세션 없음 — 세션 패널에서 로그인하거나 `npm run tistory:login` 실행",
    };
  }
  const ageDays = Math.floor((Date.now() - fs.statSync(sessionFile).mtimeMs) / 86400_000);
  const result = await timed(() => verifyTistorySession());
  if (!result.ok) {
    return {
      id: "tistory",
      label: "Tistory",
      status: "warn",
      detail: `세션 확인 실패(네트워크) — ${result.err.slice(0, 60)}`,
      latencyMs: result.ms,
    };
  }
  const check = result.value;
  if (check.ok) {
    return {
      id: "tistory",
      label: "Tistory",
      status: "ok",
      detail: `로그인 유효 — 관리자 접근 확인 (세션 ${ageDays}일 전 갱신)`,
      latencyMs: result.ms,
    };
  }
  if (check.reason === "unknown") {
    return {
      id: "tistory",
      label: "Tistory",
      status: "warn",
      detail: `세션 상태 판정 실패 — ${check.detail}. 만료로 단정할 수 없어 재로그인 전 재확인 필요`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "tistory",
    label: "Tistory",
    status: "down",
    detail: `세션 만료 — ${check.detail}. 세션 패널에서 재로그인 필요`,
    latencyMs: result.ms,
  };
}

async function checkRss(id: string, label: string, url: string): Promise<ServiceHealth> {
  const result = await timed(async () => {
    return await fetch(url, {
      method: "HEAD",
      signal: AbortSignal.timeout(TIMEOUT),
      headers: {
        "User-Agent":
          `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${userAgentTag()}`,
      },
    });
  });
  if (!result.ok) {
    return {
      id,
      label,
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id,
      label,
      status: "warn",
      detail: `HTTP ${result.value.status} (HEAD 미지원일 수 있음)`,
      latencyMs: result.ms,
    };
  }
  return {
    id,
    label,
    status: "ok",
    detail: `정상 (${result.ms}ms)`,
    latencyMs: result.ms,
  };
}

export async function GET(req: Request) {
  const refresh = new URL(req.url).searchParams.get("refresh") === "1";
  if (!refresh && cachedHealth && cachedHealth.expiresAt > Date.now()) {
    return NextResponse.json(cachedHealth.value, {
      headers: {
        "Cache-Control": "public, max-age=60",
      },
    });
  }

  const services = await Promise.all([
    checkBedrock(req.signal),
    checkAzureOpenAI(),
    checkGsc(),
    checkTistory(),
    checkNaver(),
    checkGoogleTrends(),
    checkRss("hackernews", "Hacker News", "https://hnrss.org/frontpage"),
    checkRss("geeknews", "GeekNews", "https://feeds.feedburner.com/geeknews-feed"),
  ]);
  const body: HealthResponse = {
    fetchedAt: new Date().toISOString(),
    services,
  };
  cachedHealth = { value: body, expiresAt: Date.now() + 60_000 };
  return NextResponse.json(body, {
    headers: {
      // 클라이언트 캐시 1분 — 페이지 이동 잦아도 외부 호출 폭증 방지
      "Cache-Control": "public, max-age=60",
    },
  });
}
