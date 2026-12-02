export interface SupabaseConfig { url: string; publishableKey: string }

/** Only public connection details may cross the server/client boundary. */
export function normalizeSupabaseConfig(value: unknown): SupabaseConfig | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.url !== "string" || typeof candidate.publishableKey !== "string") return null;
  const url = candidate.url.trim(), publishableKey = candidate.publishableKey.trim();
  if (!url || !publishableKey || url.includes("YOUR_PROJECT") || publishableKey.includes("YOUR_KEY")) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  } catch { return null; }
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(publishableKey)) {
    // Legacy anon JWTs are public, but service_role and secret keys must never be serialized.
    try {
      const parts = publishableKey.split(".");
      if (parts.length !== 3) return null;
      const encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const payload: unknown = JSON.parse(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=")));
      if (!payload || typeof payload !== "object" || !("role" in payload) || payload.role !== "anon") return null;
    } catch { return null; }
  }
  return { url, publishableKey };
}

/** Dynamic property reads stay at request time instead of being inlined by next build. */
export function getSupabaseConfig(environment: Record<string, string | undefined> = process.env): SupabaseConfig | null {
  const urlName = "NEXT_PUBLIC_SUPABASE_URL";
  const keyName = "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY";
  return normalizeSupabaseConfig({ url: environment[urlName], publishableKey: environment[keyName] });
}
export function isSupabaseConfigured(config: SupabaseConfig | null): boolean {
  return normalizeSupabaseConfig(config) !== null;
}