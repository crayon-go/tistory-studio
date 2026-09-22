import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { NextResponse } from "next/server";
import { dataDir, db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FILES = {
  metadata: { name: "metadata.json", type: "application/json; charset=utf-8" },
  screenshot: { name: "screenshot.png", type: "image/png" },
  // Captured remote markup must remain readable without executing on our origin.
  html: { name: "page.html", type: "text/plain; charset=utf-8" },
} as const;

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string; file: string }> }
) {
  const { id, file } = await params;
  const spec = FILES[file as keyof typeof FILES];
  if (!spec) return NextResponse.json({ error: "지원하지 않는 진단 파일입니다." }, { status: 400 });

  const row = db()
    .prepare("SELECT diagnostics_dir FROM publish_failures WHERE id = ?")
    .get(Number(id)) as { diagnostics_dir: string | null } | undefined;
  if (!row?.diagnostics_dir) {
    return NextResponse.json({ error: "진단 디렉터리가 없습니다." }, { status: 404 });
  }

  const failuresRoot = path.resolve(dataDir(), "failures") + path.sep;
  const dir = path.resolve(/*turbopackIgnore: true*/ row.diagnostics_dir);
  if (!dir.startsWith(failuresRoot)) {
    return NextResponse.json({ error: "허용되지 않은 진단 경로입니다." }, { status: 403 });
  }

  const filePath = path.join(/*turbopackIgnore: true*/ dir, spec.name);
  if (!fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
    return NextResponse.json({ error: "진단 파일을 찾을 수 없습니다." }, { status: 404 });
  }

  const body = Readable.toWeb(fs.createReadStream(/*turbopackIgnore: true*/ filePath)) as BodyInit;
  return new Response(body, {
    headers: {
      "Content-Type": spec.type,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
