"use client";

import { useEffect } from "react";

export default function GlobalError({
  error,
  unstable_retry,
}: {
  error: Error & { digest?: string };
  unstable_retry: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <html lang="ko">
      <body>
        <title>오류 - Tistory Studio</title>
        <main
          style={{
            alignItems: "center",
            display: "flex",
            justifyContent: "center",
            minHeight: "100vh",
            padding: "1.5rem",
            textAlign: "center",
          }}
        >
          <div>
            <h1>애플리케이션을 시작하지 못했습니다</h1>
            <p>일시적인 오류일 수 있습니다. 다시 시도해 주세요.</p>
            <button type="button" onClick={unstable_retry}>
              다시 시도
            </button>
          </div>
        </main>
      </body>
    </html>
  );
}
