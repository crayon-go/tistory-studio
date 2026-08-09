// 구글 색인 자동 요청 (Google Indexing API).
//
// 목적: 새 글을 발행한 직후 구글에 "이 URL을 크롤링/색인해달라"고 알려 색인을 가속한다.
// (패시브 크롤링만 기다리면 며칠 걸릴 수 있음. 알림을 보내면 보통 더 빠르다.)
//
// ⚠️ 인증: Indexing API는 OAuth 사용자 흐름이 아니라 **서비스 계정(JSON 키)** 으로 인증한다.
//   준비 절차(1회):
//     1) Google Cloud 콘솔 → 프로젝트 생성 → "Indexing API" 사용 설정
//     2) 서비스 계정 생성 → JSON 키 다운로드
//     3) Search Console → 해당 사이트 속성 → 설정 → 사용자 및 권한 →
//        서비스 계정 이메일(xxx@xxx.iam.gserviceaccount.com)을 "소유자"로 추가
//     4) .env.local 에 키 파일 경로 지정:  GOOGLE_INDEXING_KEY_FILE=/절대/경로/key.json
//        (또는 GOOGLE_INDEXING_KEY_JSON 에 JSON 문자열 통째로)
//
// ⚠️ 정책 주의: Indexing API는 공식적으로 JobPosting/BroadcastEvent용이다. 일반 블로그
//   URL에도 실무에서 널리 쓰이지만 구글이 보장하는 용도는 아니다. 보조 수단으로 쓰고,
//   사이트맵/RSS 제출(티스토리 자동 제공)과 병행하는 것을 전제로 한다.
//   여기서는 실패해도 발행 흐름을 절대 막지 않는다(완전 fail-safe).

import fs from "node:fs";
import { google } from "googleapis";
import { JWT } from "google-auth-library";

const INDEXING_SCOPE = "https://www.googleapis.com/auth/indexing";

export interface IndexingResult {
  ok: boolean;
  skipped?: boolean; // 미설정 등으로 시도 자체를 건너뜀
  detail: string;
}

let _jwt: JWT | null = null;
let _resolved = false; // 자격증명 해석을 1회만 시도하도록

// 서비스 계정 자격증명 로드. 미설정이면 null (색인 요청은 조용히 건너뜀).
function loadCredentials(): { client_email: string; private_key: string } | null {
  const inlineJson = process.env.GOOGLE_INDEXING_KEY_JSON;
  const keyFile = process.env.GOOGLE_INDEXING_KEY_FILE;
  try {
    if (inlineJson && inlineJson.trim()) {
      const parsed = JSON.parse(inlineJson) as { client_email?: string; private_key?: string };
      if (parsed.client_email && parsed.private_key) {
        return { client_email: parsed.client_email, private_key: parsed.private_key };
      }
    }
    if (keyFile && fs.existsSync(keyFile)) {
      const parsed = JSON.parse(fs.readFileSync(keyFile, "utf8")) as {
        client_email?: string;
        private_key?: string;
      };
      if (parsed.client_email && parsed.private_key) {
        return { client_email: parsed.client_email, private_key: parsed.private_key };
      }
    }
  } catch {
    // 파싱 실패 → 미설정으로 취급
  }
  return null;
}

function jwtClient(): JWT | null {
  if (_resolved) return _jwt;
  _resolved = true;
  const creds = loadCredentials();
  if (!creds) {
    _jwt = null;
    return null;
  }
  _jwt = new JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: [INDEXING_SCOPE],
  });
  return _jwt;
}

// 색인 기능이 설정되어 있는지 (UI 표시·헬스체크용).
export function isIndexingConfigured(): boolean {
  return loadCredentials() !== null;
}

/**
 * 단일 URL의 색인을 구글에 요청한다.
 * @param url 색인 요청할 정식 URL (https://...)
 * @param type URL_UPDATED(신규/수정) | URL_DELETED(삭제). 기본 URL_UPDATED.
 * 절대 throw 하지 않는다 — 실패는 result.ok=false로만 알린다.
 */
export async function requestIndexing(
  url: string,
  type: "URL_UPDATED" | "URL_DELETED" = "URL_UPDATED"
): Promise<IndexingResult> {
  if (!/^https?:\/\//.test(url)) {
    return { ok: false, detail: `유효한 URL이 아님: ${url}` };
  }
  const auth = jwtClient();
  if (!auth) {
    return {
      ok: false,
      skipped: true,
      detail: "Indexing API 미설정 (GOOGLE_INDEXING_KEY_FILE/JSON 없음)",
    };
  }
  try {
    const indexing = google.indexing({ version: "v3", auth });
    const res = await indexing.urlNotifications.publish({
      requestBody: { url, type },
    });
    const notifyTime = res.data.urlNotificationMetadata?.latestUpdate?.notifyTime ?? "";
    return { ok: true, detail: `색인 요청됨${notifyTime ? ` (${notifyTime})` : ""}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: message.slice(0, 160) };
  }
}
