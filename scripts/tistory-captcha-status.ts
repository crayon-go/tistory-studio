// 계정에 걸린 캡차(dkaptcha) 플래그 상태를 1초 안에 확인한다.
//
//   npm run tistory:captcha
//
// 브라우저를 띄우지 않고 저장된 세션 쿠키로 에디터 페이지의 `needCaptcha`를 읽는다.
// true면 자동 발행은 무조건 막히므로 배치를 돌릴 의미가 없다.

import { CAPTCHA_FLAG_MESSAGE, checkCaptchaFlag } from "../src/lib/tistory-captcha-flag";

async function main() {
  const result = await checkCaptchaFlag();
  if (result.flagged === true) {
    console.log(`🚫 캡차 플래그 ON — ${result.detail}`);
    console.log(CAPTCHA_FLAG_MESSAGE);
    process.exitCode = 1;
    return;
  }
  if (result.flagged === false) {
    console.log(`✅ 캡차 플래그 OFF — ${result.detail}. 자동 발행 가능합니다.`);
    return;
  }
  console.log(`❔ 판정 실패 — ${result.detail}`);
  process.exitCode = 2;
}

void main();
