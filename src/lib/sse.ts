// Server-Sent Events 헬퍼.
// 썸네일 생성 API의 점진적 슬롯 결과 전송에 사용.

const ENCODER = new TextEncoder();

export interface SSEController {
  send: (event: string, data: unknown) => boolean;
  close: () => void;
}

/**
 * ReadableStream의 controller를 받아서 SSE 송신용 헬퍼를 반환.
 * 컨트롤러가 닫혔을 때 enqueue/close 예외는 swallow.
 */
export function sseController(
  controller: ReadableStreamDefaultController<Uint8Array>
): SSEController {
  let closed = false;
  return {
    send(event, data) {
      if (closed) return false;
      try {
        controller.enqueue(
          ENCODER.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        );
        return true;
      } catch {
        closed = true;
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        controller.close();
      } catch {
        // already closed
      }
    },
  };
}

export const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

/**
 * 클라이언트 측 SSE 파서.
 * fetch().body의 ReadableStream을 받아서 (event, data) 튜플을 yield.
 */
export async function* parseSSE(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<{ event: string; data: unknown }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() ?? "";

      for (const block of events) {
        if (!block.trim()) continue;
        const eventLine = block.match(/^event:\s*(\w+)/m);
        const dataLine = block.match(/^data:\s*(.+)$/m);
        if (!eventLine || !dataLine) continue;

        try {
          yield { event: eventLine[1], data: JSON.parse(dataLine[1]) };
        } catch {
          // JSON 파싱 실패한 이벤트는 스킵
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
