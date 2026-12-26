import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ createClient: vi.fn(), exchangeCodeForSession: vi.fn(), verifyOtp: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: mocks.createClient }));
import { GET as callback } from "@/app/auth/callback/route";
import { GET as confirm } from "@/app/auth/confirm/route";
const origin = "http://127.0.0.1:3000";
const session = { data: { session: { access_token: "test-session" } }, error: null };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.createClient.mockResolvedValue({ auth: { exchangeCodeForSession: mocks.exchangeCodeForSession, verifyOtp: mocks.verifyOtp } });
  mocks.exchangeCodeForSession.mockResolvedValue(session);
  mocks.verifyOtp.mockResolvedValue(session);
});
describe("authentication redirects", () => {
  it("exchanges PKCE codes and ignores caller-provided redirect destinations", async () => {
    const response = await callback(new Request(origin + "/auth/callback?code=valid-code&next=https://evil.example"));
    expect(mocks.exchangeCodeForSession).toHaveBeenCalledWith("valid-code");
    expect(response.headers.get("location")).toBe(origin + "/");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).toContain("private");
  });
  it.each(["", "?code=", "?code=a&code=b", "?code=a&error=access_denied"])("rejects malformed callback parameters %s before exchanging a code", async query => {
    const response = await callback(new Request(origin + "/auth/callback" + query));
    expect(response.headers.get("location")).toBe(origin + "/?auth_error=confirmation");
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it("returns a generic failure without exposing provider errors or tokens", async () => {
    mocks.exchangeCodeForSession.mockResolvedValue({ data: { session: null }, error: { message: "private-verifier-detail" } });
    const response = await callback(new Request(origin + "/auth/callback?code=sensitive-code"));
    expect(response.headers.get("location")).toBe(origin + "/?auth_error=confirmation");
    expect(await response.text()).not.toContain("private-verifier-detail");
    expect(response.headers.get("location")).not.toContain("sensitive-code");
  });
  it("handles a failed auth transport", async () => {
    mocks.createClient.mockRejectedValue(new Error("private configuration"));
    expect((await callback(new Request(origin + "/auth/callback?code=a"))).headers.get("location")).toBe(origin + "/?auth_error=confirmation");
  });
  it("confirms token-hash email links and preserves a fixed success destination", async () => {
    const response = await confirm(new Request(origin + "/auth/confirm?token_hash=valid-hash&type=email&next=//evil.example"));
    expect(mocks.verifyOtp).toHaveBeenCalledWith({ token_hash: "valid-hash", type: "email" });
    expect(response.headers.get("location")).toBe(origin + "/");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it.each(["?token_hash=a&type=recovery", "?token_hash=a", "?token_hash=a&type=email&type=signup", "?token_hash=a&token_hash=b&type=email"])("rejects unsupported or ambiguous confirmation parameters %s", async query => {
    expect((await confirm(new Request(origin + "/auth/confirm" + query))).headers.get("location")).toBe(origin + "/?auth_error=confirmation");
    expect(mocks.verifyOtp).not.toHaveBeenCalled();
  });
  it("requires a confirmed session even when the provider returns no explicit error", async () => {
    mocks.verifyOtp.mockResolvedValue({ data: { session: null }, error: null });
    expect((await confirm(new Request(origin + "/auth/confirm?token_hash=a&type=signup"))).headers.get("location")).toBe(origin + "/?auth_error=confirmation");
  });
});

describe("authentication behind an HTTPS reverse proxy", () => {
  beforeEach(() => vi.stubEnv("APP_ORIGIN", "https://route.example"));
  afterEach(() => vi.unstubAllEnvs());
  it.each([
    ["PKCE callback", callback, "/auth/callback?code=valid-code"],
    ["email confirmation", confirm, "/auth/confirm?token_hash=valid-hash&type=email"],
  ] as const)("returns %s to the fixed public HTTPS origin", async (_name, handler, path) => {
    const response = await handler(new Request("http://internal:8080" + path + "&next=https://evil.example", {
      headers: { host: "internal:8080", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" },
    }));
    expect(response.headers.get("location")).toBe("https://route.example/");
    expect(response.headers.get("cache-control")).toContain("no-store");
  });
  it.each([
    ["PKCE callback", callback, "/auth/callback"],
    ["email confirmation", confirm, "/auth/confirm"],
  ] as const)("keeps %s errors on the configured public origin", async (_name, handler, path) => {
    const response = await handler(new Request("http://internal:8080" + path));
    expect(response.headers.get("location")).toBe("https://route.example/?auth_error=confirmation");
  });
});
