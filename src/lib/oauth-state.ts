import { randomBytes, timingSafeEqual } from "node:crypto";

export const GSC_OAUTH_STATE_COOKIE = "gsc_oauth_state";
export const GSC_OAUTH_STATE_MAX_AGE = 10 * 60;

export function createOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function oauthStatesMatch(expected: string | undefined, actual: string | null): boolean {
  if (!expected || !actual) return false;

  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  return (
    expectedBuffer.length === actualBuffer.length &&
    timingSafeEqual(expectedBuffer, actualBuffer)
  );
}
