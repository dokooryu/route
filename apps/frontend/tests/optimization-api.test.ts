import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ runPythonOptimizer: vi.fn() }));
vi.mock("@/lib/optimization/python-runner", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/optimization/python-runner")>(),
  runPythonOptimizer: mocks.runPythonOptimizer,
}));
import { POST } from "@/app/api/optimize/route";
import { PythonOptimizerError } from "@/lib/optimization/python-runner";
function input() {
  return {
    candidates: [
      { id: "a", company: "기업A", position: "개발자", deadlineDate: "2026-10-31", deadlineTime: "23:59", estimatedHours: 3, priorityScore: 6 },
      { id: "b", company: "기업B", position: "개발자", deadlineDate: "2026-11-01", deadlineTime: null, estimatedHours: 3, priorityScore: 6 },
    ],
    options: { now: "2026-10-31T00:00:00.000Z", dailyAvailableHours: 6, todayRemainingHours: 6 },
  };
}
const result = {
  recommendedIds: ["a", "b"], excluded: [], totalScore: 12, totalHours: 6,
  checkpoints: [{ deadlineDate: "2026-10-31", deadlineTime: "23:59", capacityHours: 6, requiredHours: 6, allRequiredHours: 6 }],
  stats: { visitedNodes: 5, prunedNodes: 1 },
};
function request(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Request("http://localhost:3000/api/optimize", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal,
  });
}
beforeEach(() => { mocks.runPythonOptimizer.mockReset().mockResolvedValue(result); });

describe("Python optimization API", () => {
  it("passes validated selected candidates to Python and returns its exact result", async () => {
    const payload = input();
    const response = await POST(request(payload));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ result });
    expect(mocks.runPythonOptimizer).toHaveBeenCalledTimes(1);
    expect(mocks.runPythonOptimizer.mock.calls[0][0]).toMatchObject(payload);
    expect(mocks.runPythonOptimizer.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
  });
  it("accepts the browser Host when Next uses an internal localhost request URL", async () => {
    const response = await POST(request(input(), { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }));
    expect(response.status).toBe(200);
    expect(mocks.runPythonOptimizer).toHaveBeenCalledTimes(1);
  });
  it("rejects foreign origins before starting a Python process", async () => {
    const response = await POST(request(input(), { origin: "https://other.example.com" }));
    expect(response.status).toBe(403);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it("requires JSON content type", async () => {
    expect((await POST(request(input(), { "Content-Type": "text/plain" }))).status).toBe(415);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it("rejects malformed JSON without starting Python", async () => {
    const malformed = new Request("http://localhost:3000/api/optimize", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    expect((await POST(malformed)).status).toBe(400);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it.each([{}, { "Content-Length": "1" }] as Record<string, string>[])("bounds actual request bytes regardless of Content-Length: %j", async headers => {
    const response = await POST(request({ ...input(), padding: "x".repeat(600_000) }, headers));
    expect(response.status).toBe(413);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it("rejects an oversized declared Content-Length early", async () => {
    expect((await POST(request(input(), { "Content-Length": "600000" }))).status).toBe(413);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it.each([
    null, [], {}, { candidates: [], options: input().options },
    { ...input(), candidates: [input().candidates[0]] },
    { ...input(), candidates: "not-an-array" },
    { ...input(), options: null },
    { ...input(), options: [] },
    { ...input(), options: { ...input().options, now: "2026-10-31T09:00:00" } },
    { ...input(), options: { ...input().options, now: "invalid" } },
    { ...input(), options: { ...input().options, todayRemainingHours: -1 } },
    { ...input(), options: { ...input().options, dailyAvailableHours: 25 } },
    { ...input(), options: { ...input().options, todayRemainingHours: true } },
    { ...input(), options: { ...input().options, dailyAvailableHours: "6" } },
    { ...input(), options: { ...input().options, dailyAvailableHours: 0.001 } },
    { ...input(), options: { ...input().options, maxNodes: 99_999_999 } },
    { ...input(), options: { ...input().options, ignored: "unexpected" } },
    { ...input(), ignored: "unexpected" },
  ])("rejects malformed or client-controlled limits: %j", async payload => {
    expect((await POST(request(payload))).status).toBe(400);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it.each([
    { id: "" }, { id: "b" }, { company: "" }, { position: "" },
    { deadlineDate: "2026-02-30" }, { deadlineDate: null }, { deadlineTime: "24:00" },
    { estimatedHours: 0 }, { estimatedHours: -1 }, { estimatedHours: 1e-12 }, { estimatedHours: 0.001 },
    { estimatedHours: "3" }, { estimatedHours: true }, { estimatedHours: null },
    { priorityScore: -1 }, { priorityScore: 1.5 }, { priorityScore: true }, { priorityScore: "6" },
  ])("rejects invalid candidate input: %j", async patch => {
    const payload = input();
    const invalid = { ...payload, candidates: [{ ...payload.candidates[0], ...patch }, payload.candidates[1]] };
    expect((await POST(request(invalid))).status).toBe(400);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it("accepts 200 candidates and rejects 201 before invoking Python", async () => {
    const payload = input();
    const candidates = Array.from({ length: 200 }, (_, index) => ({ ...payload.candidates[0], id: `job-${index}` }));
    expect((await POST(request({ ...payload, candidates }))).status).toBe(200);
    expect(mocks.runPythonOptimizer).toHaveBeenCalledTimes(1);
    mocks.runPythonOptimizer.mockClear();
    expect((await POST(request({ ...payload, candidates: [...candidates, { ...payload.candidates[0], id: "job-200" }] }))).status).toBe(400);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
  it("accepts 200 candidates with maximum-length Korean company and position fields", async () => {
    const payload = input();
    const candidates = Array.from({ length: 200 }, (_, index) => ({
      ...payload.candidates[0], id: `long-job-${index}`, company: "가".repeat(160), position: "나".repeat(240),
    }));
    const largeValidInput = { ...payload, candidates };
    const bytes = Buffer.byteLength(JSON.stringify(largeValidInput), "utf8");
    expect(bytes).toBeGreaterThan(64 * 1024);
    expect(bytes).toBeLessThan(512 * 1024);
    expect((await POST(request(largeValidInput))).status).toBe(200);
    expect(mocks.runPythonOptimizer).toHaveBeenCalledTimes(1);
    expect(mocks.runPythonOptimizer.mock.calls[0][0].candidates).toEqual(candidates);
  });
  it.each([
    ["PYTHON_UNAVAILABLE", 503], ["OPTIMIZATION_TIMEOUT", 504], ["SEARCH_LIMIT", 422],
    ["OPTIMIZATION_FAILED", 500], ["REQUEST_ABORTED", 499], ["BUSY", 429],
  ] as const)("returns a safe %s failure without a partial result", async (code, status) => {
    const message = "계산을 완료하지 못했습니다. 다시 비교해 주세요.";
    mocks.runPythonOptimizer.mockRejectedValue(new PythonOptimizerError(code, message, status));
    const response = await POST(request(input()));
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: { code, message } });
  });
  it("does not expose Python paths, tracebacks, or unexpected exception messages", async () => {
    mocks.runPythonOptimizer.mockRejectedValue(new Error("private Python traceback at C:/private/python.exe"));
    const response = await POST(request(input()));
    expect(response.status).toBe(500);
    const json = await response.json();
    expect(json.error.code).toBe("OPTIMIZATION_FAILED");
    expect(JSON.stringify(json)).not.toContain("private");
    expect(json.result).toBeUndefined();
  });
  it("does not launch a computation for an already cancelled request", async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await POST(request(input(), {}, controller.signal))).status).toBe(499);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
});
describe("optimization API behind an HTTPS reverse proxy", () => {
  beforeEach(() => vi.stubEnv("APP_ORIGIN", "https://route.example"));
  afterEach(() => vi.unstubAllEnvs());
  it("accepts the public HTTPS origin while Next receives internal HTTP", async () => {
    const response = await POST(request(input(), { host: "internal:8080", origin: "https://route.example" }));
    expect(response.status).toBe(200);
    expect(mocks.runPythonOptimizer).toHaveBeenCalledTimes(1);
  });
  it("rejects forged forwarded origins before starting Python", async () => {
    const response = await POST(request(input(), {
      host: "evil.example", origin: "https://evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https",
    }));
    expect(response.status).toBe(403);
    expect(mocks.runPythonOptimizer).not.toHaveBeenCalled();
  });
});
