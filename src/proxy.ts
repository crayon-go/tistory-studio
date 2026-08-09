import { NextResponse, type NextRequest } from "next/server";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

export function proxy(request: NextRequest) {
  if (!MUTATING_METHODS.has(request.method)) {
    return NextResponse.next();
  }

  const origin = request.headers.get("origin");
  if (!origin || !isAllowedLoopbackOrigin(request.nextUrl, origin)) {
    return Response.json(
      { error: "허용되지 않은 출처의 요청입니다." },
      { status: 403 }
    );
  }

  return NextResponse.next();
}

function isAllowedLoopbackOrigin(requestUrl: URL, origin: string): boolean {
  try {
    const originUrl = new URL(origin);
    return (
      LOOPBACK_HOSTS.has(requestUrl.hostname) &&
      LOOPBACK_HOSTS.has(originUrl.hostname) &&
      requestUrl.protocol === originUrl.protocol &&
      effectivePort(requestUrl) === effectivePort(originUrl)
    );
  } catch {
    return false;
  }
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

export const config = {
  matcher: "/api/:path*",
};
