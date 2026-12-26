import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetchJobPage: vi.fn(), fetchPublicJson: vi.fn() }));
vi.mock("@/lib/security/safe-fetch", () => mocks);
import { POST } from "@/app/api/analyze/route";
import { AppError } from "@/lib/security/errors";
function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost:3000/api/analyze", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchJobPage.mockResolvedValue({ url: "https://example.com/job/", body: Buffer.from('<meta charset="utf-8"><script type="application/ld+json">{"@type":"JobPosting","title":"개발자","hiringOrganization":{"name":"기업"},"validThrough":"2026-11-30"}</script>') });
});
describe("analysis API", () => {
  it("connects fetched bytes to the real extraction pipeline", async () => {
    const response = await POST(request({ url: "https://example.com/job/" }));
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ method: "json-ld", draft: { company: "기업", position: "개발자", deadlineDate: "2026-11-30", deadlineTime: null } });
  });
  it("rejects foreign origins before fetching", async () => {
    expect((await POST(request({ url: "https://example.com/job" }, { origin: "https://another.example.com" }))).status).toBe(403);
    expect(mocks.fetchJobPage).not.toHaveBeenCalled();
  });
  it.each([{}, { url: "" }, { url: 123 }, { url: "x".repeat(2049) }])("rejects invalid input %j", async input => {
    expect((await POST(request(input))).status).toBe(400); expect(mocks.fetchJobPage).not.toHaveBeenCalled();
  });
  it("bounds request bytes without trusting Content-Length", async () => {
    expect((await POST(request({ url: "x".repeat(9000) }))).status).toBe(413); expect(mocks.fetchJobPage).not.toHaveBeenCalled();
  });
  it("requires JSON", async () => expect((await POST(request({ url: "https://example.com" }, { "Content-Type": "text/plain" }))).status).toBe(415));
  it("reports a restricted source without hiding its reason", async () => {
    mocks.fetchJobPage.mockRejectedValue(new AppError("ACCESS_RESTRICTED", "사이트가 접근을 제한했습니다 (HTTP 429).", 422));
    const response = await POST(request({ url: "https://example.com/job" })); expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "ACCESS_RESTRICTED", message: expect.stringContaining("429") } });
  });
  it("does not leak unexpected error details", async () => {
    mocks.fetchJobPage.mockRejectedValue(new Error("private transport internals"));
    const response = await POST(request({ url: "https://example.com/job" })); expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("private transport");
  });
});

it("allows the browser's same-origin Host when Next uses an internal localhost URL", async () => {
  const response = await POST(request({ url: "https://example.com/job" }, { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }));
  expect(response.status).toBe(200);
  expect(mocks.fetchJobPage).toHaveBeenCalledTimes(1);
});
describe("analysis API behind an HTTPS reverse proxy", () => {
  beforeEach(() => vi.stubEnv("APP_ORIGIN", "https://route.example"));
  afterEach(() => vi.unstubAllEnvs());
  it("accepts the configured public HTTPS origin with an internal HTTP request URL", async () => {
    const response = await POST(request({ url: "https://example.com/job" }, { host: "internal:8080", origin: "https://route.example" }));
    expect(response.status).toBe(200);
    expect(mocks.fetchJobPage).toHaveBeenCalledTimes(1);
  });
  it("rejects a spoofed forwarded host before fetching", async () => {
    const response = await POST(request({ url: "https://example.com/job" }, {
      host: "evil.example", origin: "https://evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https",
    }));
    expect(response.status).toBe(403);
    expect(mocks.fetchJobPage).not.toHaveBeenCalled();
  });
});
