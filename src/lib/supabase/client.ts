"use client";
import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseConfig } from "./config";
export { isSupabaseConfigured } from "./config";
let client: SupabaseClient | undefined;
export function createClient(): SupabaseClient {
  const config = getSupabaseConfig();
  if (!config) throw new Error("Supabase 연결 설정을 확인해 주세요.");
  client ??= createBrowserClient(config.url, config.publishableKey, {
    global: { fetch: (input, init) => fetch(input, { ...init,
      signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(init?.signal ? [init.signal] : [])]),
    }) },
  });
  return client;
}
