import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.TISTORY_E2E_DIST_DIR ?? ".next",
  typescript: {
    tsconfigPath: process.env.TISTORY_E2E_TSCONFIG ?? "tsconfig.json",
  },
  // 무거운 native·서버 전용 라이브러리는 클라이언트 번들에 포함되면 안 됨.
  // Next 15+에서는 'serverExternalPackages'로 명시.
  serverExternalPackages: [
    "sharp",
    "better-sqlite3",
    "@anthropic-ai/bedrock-sdk",
    "@aws-sdk/client-sts",
    "googleapis",
    "google-trends-api",
    "youtube-transcript",
    "playwright",
    "playwright-core",
  ],
};

export default nextConfig;
