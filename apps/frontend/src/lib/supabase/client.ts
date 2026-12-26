"use client";
import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeSupabaseConfig, type SupabaseConfig } from "./config";
export { isSupabaseConfigured } from "./config";
let browserClient: { url: string; publishableKey: string; client: SupabaseClient } | undefined;

/** Settings come from the request-rendered page; never cache configuration on the server. */
export function createClient(settings: SupabaseConfig | null): SupabaseClient {
  const config = normalizeSupabaseConfig(settings);
  if (!config) throw new Error("Supabase 연결 설정을 확인해 주세요.");
  const inBrowser = typeof window !== "undefined";
  if (inBrowser && browserClient?.url === config.url && browserClient.publishableKey === config.publishableKey) return browserClient.client;
  const client = createBrowserClient(config.url, config.publishableKey, {
    // The SDK's global singleton must not override this request's explicit configuration.
    isSingleton: false,
    global: { fetch: (input, init) => fetch(input, { ...init,
      signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(init?.signal ? [init.signal] : [])]),
    }) },
  });
  if (inBrowser) browserClient = { ...config, client };
  return client;
}