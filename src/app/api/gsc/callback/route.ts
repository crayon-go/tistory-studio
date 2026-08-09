import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { oauthClient, saveTokens } from "@/lib/gsc";
import { GSC_OAUTH_STATE_COOKIE, oauthStatesMatch } from "@/lib/oauth-state";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const error = url.searchParams.get("error");
  const state = url.searchParams.get("state");
  const cookieStore = await cookies();
  const expectedState = cookieStore.get(GSC_OAUTH_STATE_COOKIE)?.value;
  cookieStore.delete(GSC_OAUTH_STATE_COOKIE);

  if (!oauthStatesMatch(expectedState, state)) {
    return NextResponse.redirect(new URL("/analytics?gsc_error=invalid_state", req.url));
  }

  if (error) {
    return NextResponse.redirect(
      new URL(`/analytics?gsc_error=${encodeURIComponent(error)}`, req.url)
    );
  }
  if (!code) {
    return NextResponse.redirect(new URL("/analytics?gsc_error=no_code", req.url));
  }

  try {
    const client = oauthClient();
    const { tokens } = await client.getToken(code);
    saveTokens(tokens);
    return NextResponse.redirect(new URL("/analytics?gsc_connected=1", req.url));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.redirect(
      new URL(`/analytics?gsc_error=${encodeURIComponent(message)}`, req.url)
    );
  }
}
