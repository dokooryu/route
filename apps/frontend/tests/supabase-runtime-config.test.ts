import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { SupabaseConfig } from "@/lib/supabase/config";

const mocks = vi.hoisted(() => ({
  connection: vi.fn(async () => {}), cookies: vi.fn(),
  createBrowserClient: vi.fn(), createServerClient: vi.fn(),
}));
vi.mock("next/server", () => ({ connection: mocks.connection }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@supabase/ssr", () => ({ createBrowserClient: mocks.createBrowserClient, createServerClient: mocks.createServerClient }));
vi.mock("@/components/dashboard", () => ({ Dashboard: () => null }));

const FIRST = { url: "https://first.example.com", publishableKey: "sb_publishable_first_example" };
const SECOND = { url: "https://second.example.com", publishableKey: "sb_publishable_second_example" };
const legacy = (role: string) => "header." + Buffer.from(JSON.stringify({ role })).toString("base64url") + ".signature";
function setEnvironment(config: SupabaseConfig | null) {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", config?.url);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", config?.publishableKey);
}
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  mocks.connection.mockResolvedValue(undefined);
  let sequence = 0;
  mocks.createBrowserClient.mockImplementation(() => ({ sequence: ++sequence }));
  mocks.createServerClient.mockImplementation(() => ({ sequence: ++sequence }));
  mocks.cookies.mockResolvedValue({ getAll: () => [], set: vi.fn() });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("runtime Supabase public settings", () => {
  it("reads values supplied after module initialization instead of retaining build-time settings", async () => {
    setEnvironment(null);
    const { getSupabaseConfig } = await import("@/lib/supabase/config");
    expect(getSupabaseConfig()).toBeNull();
    setEnvironment(FIRST); const firstRequest = getSupabaseConfig();
    setEnvironment(SECOND); const secondRequest = getSupabaseConfig();
    expect(firstRequest).toEqual(FIRST); expect(secondRequest).toEqual(SECOND);
    expect(firstRequest).toEqual(FIRST);
  });
  it("only exports the URL and public key from a larger runtime environment", async () => {
    const { getSupabaseConfig } = await import("@/lib/supabase/config");
    const settings = getSupabaseConfig({ NEXT_PUBLIC_SUPABASE_URL: FIRST.url,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: FIRST.publishableKey,
      SUPABASE_SECRET_KEY: "private-value-not-for-the-browser", DATABASE_URL: "postgresql://private" });
    expect(settings).toEqual(FIRST);
    expect(Object.keys(settings!)).toEqual(["url", "publishableKey"]);
    expect(JSON.stringify(settings)).not.toContain("private");
  });
  it.each(["sb_secret_private_example", legacy("service_role"), "not-a-public-key"])("rejects non-public credentials", async publishableKey => {
    const { normalizeSupabaseConfig, isSupabaseConfigured } = await import("@/lib/supabase/config");
    const settings = normalizeSupabaseConfig({ ...FIRST, publishableKey });
    expect(settings).toBeNull(); expect(isSupabaseConfigured(settings)).toBe(false);
  });
  it("supports the legacy public anon key", async () => {
    const { normalizeSupabaseConfig } = await import("@/lib/supabase/config");
    expect(normalizeSupabaseConfig({ ...FIRST, publishableKey: legacy("anon") })).toEqual({ ...FIRST, publishableKey: legacy("anon") });
  });
  it.each(["http://example.com", "https://user:password@example.com", "https://example.com?secret=value"])("rejects unsuitable project URLs", async url => {
    const { normalizeSupabaseConfig } = await import("@/lib/supabase/config");
    expect(normalizeSupabaseConfig({ ...FIRST, url })).toBeNull();
  });
  it("waits for the request before reading and serializing settings for Dashboard", async () => {
    setEnvironment(null);
    mocks.connection.mockImplementationOnce(async () => { setEnvironment(SECOND); });
    const { default: Home } = await import("@/app/page");
    const page = await Home() as ReactElement<{ supabaseConfig: SupabaseConfig | null }>;
    expect(mocks.connection).toHaveBeenCalledOnce();
    expect(page.props.supabaseConfig).toEqual(SECOND);
  });
  it("renders an explicit null configuration for guest mode", async () => {
    setEnvironment(null);
    const { default: Home } = await import("@/app/page");
    const page = await Home() as ReactElement<{ supabaseConfig: SupabaseConfig | null }>;
    expect(page.props.supabaseConfig).toBeNull();
  });
});

describe("Supabase client configuration isolation", () => {
  it("does not share a browser client factory result between server requests", async () => {
    const { createClient } = await import("@/lib/supabase/client");
    const first = createClient(FIRST), second = createClient(FIRST);
    expect(first).not.toBe(second);
    expect(mocks.createBrowserClient).toHaveBeenCalledTimes(2);
    for (const call of mocks.createBrowserClient.mock.calls) expect(call[2].isSingleton).toBe(false);
  });
  it("reuses the client only in the browser and only for matching public settings", async () => {
    vi.stubGlobal("window", {});
    const { createClient } = await import("@/lib/supabase/client");
    const first = createClient(FIRST);
    expect(createClient({ ...FIRST })).toBe(first);
    const second = createClient(SECOND);
    expect(second).not.toBe(first);
    expect(mocks.createBrowserClient).toHaveBeenCalledTimes(2);
    expect(mocks.createBrowserClient.mock.calls.map(call => call.slice(0, 2))).toEqual([
      [FIRST.url, FIRST.publishableKey], [SECOND.url, SECOND.publishableKey],
    ]);
  });
  it("requires explicit valid public settings instead of falling back to build-time env", async () => {
    setEnvironment(FIRST);
    const { createClient } = await import("@/lib/supabase/client");
    expect(() => createClient(null)).toThrow("연결 설정");
    expect(mocks.createBrowserClient).not.toHaveBeenCalled();
  });
  it("creates per-request server clients using the current runtime settings", async () => {
    const { createClient } = await import("@/lib/supabase/server");
    setEnvironment(FIRST); const first = await createClient();
    setEnvironment(SECOND); const second = await createClient();
    expect(first).not.toBe(second);
    expect(mocks.createServerClient.mock.calls.map(call => call.slice(0, 2))).toEqual([
      [FIRST.url, FIRST.publishableKey], [SECOND.url, SECOND.publishableKey],
    ]);
  });
});