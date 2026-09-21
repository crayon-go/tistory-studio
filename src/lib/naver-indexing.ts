// 네이버 색인 자동 요청 — IndexNow 프로토콜 (searchadvisor.naver.com/indexnow).
//
// 네이버의 IndexNow 연동은 Google 검색 등록과 별도로 동작한다.
//
// 준비 절차(1회, docs/manual-blog-setup.md 참조):
//   1) 임의의 영숫자 키(8~128자) 생성 → .env.local 에 NAVER_INDEXNOW_KEY=... 저장
//   2) 키 파일을 블로그와 같은 호스트에서 접근 가능하게 제공 (CDN 업로드만으로는 불충분)
//   3) NAVER_INDEXNOW_KEY_LOCATION 에 그 URL 지정
//
// 실패해도 발행 흐름을 막지 않으며, 접수 성공을 색인 완료로 간주하지 않는다.

const INDEXNOW_ENDPOINT = "https://searchadvisor.naver.com/indexnow";
const TIMEOUT = 8000;

export interface NaverIndexingResult {
  ok: boolean;
  skipped?: boolean; // 미설정 등으로 시도 자체를 건너뜀
  detail: string;
}

export function isNaverIndexingConfigured(): boolean {
  return Boolean(process.env.NAVER_INDEXNOW_KEY);
}

export async function requestNaverIndexing(urls: string[]): Promise<NaverIndexingResult> {
  const key = process.env.NAVER_INDEXNOW_KEY;
  if (!key) {
    return { ok: false, skipped: true, detail: "NAVER_INDEXNOW_KEY 미설정 — 건너뜀" };
  }
  const valid = urls.filter((u) => /^https?:\/\//.test(u));
  if (valid.length === 0) {
    return { ok: false, skipped: true, detail: "요청할 URL 없음" };
  }

  const host = new URL(valid[0]).host;
  const keyLocation =
    process.env.NAVER_INDEXNOW_KEY_LOCATION ?? `https://${host}/images/${key}.txt`;

  try {
    const res = await fetch(INDEXNOW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      signal: AbortSignal.timeout(TIMEOUT),
      body: JSON.stringify({
        host,
        key,
        keyLocation,
        urlList: valid.slice(0, 100),
      }),
    });
    // IndexNow는 200(처리됨)/202(접수됨)를 성공으로 본다.
    if (res.ok || res.status === 202) {
      return { ok: true, detail: `IndexNow ${res.status} — ${valid.length}건 접수` };
    }
    const text = await res.text().catch(() => "");
    return { ok: false, detail: `IndexNow HTTP ${res.status} ${text.slice(0, 120)}` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
