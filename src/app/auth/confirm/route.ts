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
  const hashes = params.getAll("token_hash"), types = params.getAll("type");
  const tokenHash = hashes.length === 1 ? hashes[0] : "";
  const type = types.length === 1 ? types[0] : "";
  // This route confirms signup/email links only; password recovery needs its own flow.
  if (!tokenHash || tokenHash.length > 4096 || (type !== "email" && type !== "signup")) return finish(request, false);
  try {
    const client = await createClient();
    const { data, error } = await client.auth.verifyOtp({ token_hash: tokenHash, type });
    return finish(request, !error && Boolean(data.session));
  } catch { return finish(request, false); }
}
