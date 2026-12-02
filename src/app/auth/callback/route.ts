import { NextResponse } from "next/server";
import { requestOrigin } from "@/lib/security/request-origin";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
function finish(request: Request, success: boolean) {
  const destination = new URL("/", requestOrigin(request));
  if (!success) destination.searchParams.set("auth_error", "confirmation");
  const response = NextResponse.redirect(destination);
  response.headers.set("Cache-Control", "private, no-cache, no-store, must-revalidate, max-age=0");
  response.headers.set("Pragma", "no-cache"); response.headers.set("Expires", "0");
  return response;
}
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const codes = params.getAll("code");
  const code = codes.length === 1 ? codes[0] : "";
  if (!code || code.length > 4096 || params.has("error")) return finish(request, false);
  try {
    const client = await createClient();
    const { data, error } = await client.auth.exchangeCodeForSession(code);
    return finish(request, !error && Boolean(data.session));
  } catch { return finish(request, false); }
}
