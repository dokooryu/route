import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getSupabaseConfig } from "@/lib/supabase/config";
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });
  const settings = getSupabaseConfig();
  if (!settings || !request.cookies.getAll().some(cookie => /^sb-.+-auth-token(?:\.\d+)?$/.test(cookie.name))) return response;
  const client = createServerClient(settings.url, settings.publishableKey, {
    global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.any([
      AbortSignal.timeout(8_000), ...(init?.signal ? [init.signal] : []),
    ]) }) },
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll(cookies, headers) {
        cookies.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        Object.entries(headers ?? {}).forEach(([name, value]) => response.headers.set(name, value));
      },
    },
  });
  // Public guest mode stays available when the auth service is temporarily offline.
  // Per-user database access is independently enforced by the user's JWT and RLS.
  try { await client.auth.getClaims(); } catch { /* The browser exposes a retryable auth error. */ }
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}
export const config = { matcher: ["/"] };
