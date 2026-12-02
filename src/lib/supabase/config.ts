export interface SupabaseConfig { url: string; publishableKey: string }
export function getSupabaseConfig(): SupabaseConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  if (!url || !publishableKey || url.includes("YOUR_PROJECT") || publishableKey.includes("YOUR_KEY")) return null;
  try { if (new URL(url).protocol !== "https:") return null; } catch { return null; }
  return { url, publishableKey };
}
export function isSupabaseConfigured(): boolean { return getSupabaseConfig() !== null; }
