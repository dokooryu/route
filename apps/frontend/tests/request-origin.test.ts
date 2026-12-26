import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestOrigin } from "@/lib/security/request-origin";
const keys = ["APP_ORIGIN", "VERCEL", "VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL"] as const;
beforeEach(() => { for (const key of keys) vi.stubEnv(key, undefined); });
afterEach(() => vi.unstubAllEnvs());
function request(host = "127.0.0.1:3000") {
  return new Request("http://localhost:3000/auth/callback", { headers: {
    host, "x-forwarded-host": "evil.example", "x-forwarded-proto": "https",
  } });
}
describe("trusted runtime request origins", () => {
  it("uses the configured HTTPS origin behind an internal HTTP proxy", () => {
    vi.stubEnv("APP_ORIGIN", "https://route.example/");
    expect(requestOrigin(request("internal:8080"))).toBe("https://route.example");
  });
  it("reads configuration at request time instead of module initialization", () => {
    vi.stubEnv("APP_ORIGIN", "https://first.example");
    expect(requestOrigin(request())).toBe("https://first.example");
    vi.stubEnv("APP_ORIGIN", "https://second.example");
    expect(requestOrigin(request())).toBe("https://second.example");
  });
  it.each(["https://user:password@route.example", "https://route.example/path", "https://route.example?x=1", "https://route.example#x", "http://route.example", "javascript:alert(1)", "not-a-url"])("fails closed for invalid APP_ORIGIN: %s", value => {
    vi.stubEnv("APP_ORIGIN", value);
    expect(() => requestOrigin(request())).toThrow();
  });
  it("preserves local Host behavior and ignores forwarded headers", () => {
    expect(requestOrigin(request())).toBe("http://127.0.0.1:3000");
  });
  it("allows an explicit local HTTP origin", () => {
    vi.stubEnv("APP_ORIGIN", "http://127.0.0.1:3000");
    expect(requestOrigin(request())).toBe("http://127.0.0.1:3000");
  });
  it("matches production and preview hosts only against trusted Vercel environment origins", () => {
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "route-preview-123.vercel.app");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "route.vercel.app");
    expect(requestOrigin(request("route.vercel.app"))).toBe("https://route.vercel.app");
    expect(requestOrigin(request("route-preview-123.vercel.app"))).toBe("https://route-preview-123.vercel.app");
    expect(requestOrigin(request("evil.example"))).toBe("https://route-preview-123.vercel.app");
  });
  it("does not use Vercel variables outside Vercel or malformed fallback hosts", () => {
    vi.stubEnv("VERCEL_URL", "evil.example");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "route.vercel.app/evil");
    expect(requestOrigin(request())).toBe("http://127.0.0.1:3000");
    vi.stubEnv("VERCEL", "1");
    expect(requestOrigin(request())).toBe("http://127.0.0.1:3000");
  });
  it("keeps APP_ORIGIN authoritative even when a Vercel alias matches Host", () => {
    vi.stubEnv("APP_ORIGIN", "https://route.example");
    vi.stubEnv("VERCEL", "1");
    vi.stubEnv("VERCEL_URL", "route-preview.vercel.app");
    expect(requestOrigin(request("route-preview.vercel.app"))).toBe("https://route.example");
  });
});
