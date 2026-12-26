import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getSupabaseConfig } from "./config";

/** Create per-request clients only; this helper writes cookies in route handlers/server actions. */
export async function createClient() {
  const config = getSupabaseConfig();
  if (!config) throw new Error("Supabase 연결 설정을 확인해 주세요.");
  const cookieStore = await cookies();
  return createServerClient(config.url, config.publishableKey, {
    cookies: {
      getAll() { return cookieStore.getAll(); },
      setAll(cookiesToSet) {
        // Auth callback responses explicitly carry no-store headers.
        for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, options);
      },
    },
  });
}
