import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { authorizeUrl } from "@/lib/gsc";
import {
  createOAuthState,
  GSC_OAUTH_STATE_COOKIE,
  GSC_OAUTH_STATE_MAX_AGE,
} from "@/lib/oauth-state";

export async function GET(req: Request) {
  const state = createOAuthState();
  const cookieStore = await cookies();
  cookieStore.set(GSC_OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: new URL(req.url).protocol === "https:",
    path: "/api/gsc",
    maxAge: GSC_OAUTH_STATE_MAX_AGE,
  });
  return NextResponse.redirect(authorizeUrl(state));
}
