// 티스토리(카카오) 로그인 세션을 1회 저장하는 스크립트.
//   npm run tistory:login
// headed 크롬이 열리면 카카오 계정으로 로그인하고, 로그인이 끝나면
// 터미널에서 Enter를 눌러 storageState를 저장한다.
//
// 저장 위치: {TISTORY_DATA_DIR | ~/.tistory-studio}/tistory-session.json
// 이 파일을 src/lib/tistory-publish.ts가 재사용해 자동 발행한다.

import "../envConfig";

import { blogUrl } from "../src/lib/blog-url";

import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import readline from "node:readline";
import { chromium } from "playwright";

const DATA_DIR = process.env.TISTORY_DATA_DIR
  ? path.resolve(process.env.TISTORY_DATA_DIR)
  : path.join(os.homedir(), ".tistory-studio");

const SESSION_PATH = path.join(DATA_DIR, "tistory-session.json");
const BLOG_URL = blogUrl();

function waitForEnter(prompt: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(prompt, () => { rl.close(); resolve(); }));
}

async function main() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();

  // 티스토리 로그인 페이지로 이동 (카카오 로그인으로 리다이렉트됨)
  await page.goto("https://www.tistory.com/auth/login");

  console.log("\n=== 티스토리 로그인 ===");
  console.log("열린 브라우저에서 카카오 계정으로 로그인하세요.");
  console.log(`로그인 후 ${BLOG_URL}/manage 가 정상적으로 열리는지 확인하세요.`);
  await waitForEnter("\n로그인이 완료되면 이 터미널에서 Enter를 누르세요... ");

  await context.storageState({ path: SESSION_PATH });
  console.log(`\n세션 저장 완료: ${SESSION_PATH}`);

  await browser.close();
}

main().catch((err) => {
  console.error("로그인 스크립트 실패:", err);
  process.exit(1);
});
