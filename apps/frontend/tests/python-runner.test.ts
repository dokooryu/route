import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { join } from "node:path";
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
import {
  runPythonOptimizer, PythonOptimizerError, OPTIMIZER_TIMEOUT_MS,
  MAX_OPTIMIZER_INPUT_BYTES, MAX_OPTIMIZER_STDOUT_BYTES, MAX_OPTIMIZER_STDERR_BYTES,
} from "@/lib/optimization/python-runner";
import type { OptimizationInput, OptimizationResult } from "@/lib/optimization/types";
const input: OptimizationInput = {
  candidates: [{ id: "a", company: "기업", position: "개발자", deadlineDate: "2026-11-01", deadlineTime: "18:00", estimatedHours: 2, priorityScore: 5 }],
  options: { now: "2026-10-31T00:00:00.000Z", dailyAvailableHours: 4, todayRemainingHours: 2 },
};
function result(): OptimizationResult {
  return { recommendedIds: ["a"], excluded: [], totalScore: 5, totalHours: 2,
    checkpoints: [{ deadlineDate: "2026-11-01", deadlineTime: "18:00", capacityHours: 6, requiredHours: 2, allRequiredHours: 2 }],
    stats: { visitedNodes: 2, prunedNodes: 0 } };
}
interface FakeChild extends EventEmitter {
  pid: number | undefined;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: EventEmitter & { end: ReturnType<typeof vi.fn> };
  kill: ReturnType<typeof vi.fn>;
  closed: boolean;
}
function child(pid: number | null = 4321): FakeChild {
  const process = Object.assign(new EventEmitter(), {
    pid: pid ?? undefined, stdout: new PassThrough(), stderr: new PassThrough(),
    stdin: Object.assign(new EventEmitter(), { end: vi.fn() }), kill: vi.fn(), closed: false,
  });
  process.on("close", () => { process.closed = true; });
  process.kill.mockImplementation(() => { queueMicrotask(() => process.emit("close", null)); return true; });
  children.push(process); return process;
}
let children: FakeChild[] = [];
function complete(process: FakeChild, payload: unknown = { result: result() }, code: number | null = 0) {
  process.stdout.emit("data", Buffer.from(JSON.stringify(payload), "utf8")); process.emit("close", code);
}
beforeEach(() => {
  children = []; vi.clearAllMocks(); vi.stubEnv("PYTHON_EXECUTABLE", "test-python");
  mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => complete(process)); return process; });
});
afterEach(async () => {
  for (const process of children) if (!process.closed) complete(process);
  await Promise.resolve(); vi.useRealTimers(); vi.unstubAllEnvs();
});

describe("isolated Python optimizer transport", () => {
  it("uses a fixed script and argv, sends Unicode JSON on stdin, and never opens a shell", async () => {
    vi.stubEnv("PYTHON_EXECUTABLE", "C:\\Program Files\\Python313\\python.exe");
    expect(await runPythonOptimizer(input)).toEqual(result());
    expect(mocks.spawn).toHaveBeenCalledWith("C:\\Program Files\\Python313\\python.exe",
      ["-I", "-X", "utf8", "-u", join(process.cwd(), "..", "..", "services", "optimizer", "optimizer.py")],
      expect.objectContaining({ shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }));
    expect(children[0].stdin.end).toHaveBeenCalledWith(JSON.stringify(input), "utf8");
    expect(mocks.spawn.mock.calls[0][1]).not.toContain(input.candidates[0].company);
  });
  it("reassembles UTF-8 split across stdout chunks", async () => {
    const unicodeInput = { ...input, candidates: [{ ...input.candidates[0], id: "채용" }] };
    const unicodeResult = { ...result(), recommendedIds: ["채용"] };
    mocks.spawn.mockImplementation(() => {
      const process = child(); queueMicrotask(() => {
        const bytes = Buffer.from(JSON.stringify({ result: unicodeResult }), "utf8");
        for (let offset = 0; offset < bytes.length; offset += 3) process.stdout.emit("data", bytes.subarray(offset, offset + 3));
        process.emit("close", 0);
      }); return process;
    });
    expect(await runPythonOptimizer(unicodeInput)).toEqual(unicodeResult);
  });
  it("only falls back after ENOENT when no executable was explicitly configured", async () => {
    vi.stubEnv("PYTHON_EXECUTABLE", "");
    mocks.spawn.mockImplementationOnce(() => {
      const process = child(null); queueMicrotask(() => {
        process.emit("error", Object.assign(new Error("private missing executable"), { code: "ENOENT" })); process.emit("close", -2);
      }); return process;
    });
    expect(await runPythonOptimizer(input)).toEqual(result());
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.calls.map(call => call[0])).toEqual(process.platform === "win32" ? ["python", "py"] : ["python3", "python"]);
    if (process.platform === "win32") expect(mocks.spawn.mock.calls[1][1][0]).toBe("-3");
  });
  it("reports missing configured Python without forwarding executable paths or attempting a shell fallback", async () => {
    mocks.spawn.mockImplementation(() => {
      const process = child(null); queueMicrotask(() => {
        process.emit("error", Object.assign(new Error("secret executable location"), { code: "ENOENT" })); process.emit("close", -2);
      }); return process;
    });
    const outcome = await runPythonOptimizer(input).catch(error => error);
    expect(outcome).toMatchObject({ code: "PYTHON_UNAVAILABLE", status: 503 });
    expect(outcome.message).not.toContain("secret executable location"); expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });
  it("reports synchronous spawn errors without private details", async () => {
    mocks.spawn.mockImplementation(() => { throw Object.assign(new Error("private path"), { code: "EACCES" }); });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "PYTHON_UNAVAILABLE", status: 503 });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });
  it("does not fall back on permission errors", async () => {
    vi.stubEnv("PYTHON_EXECUTABLE", "");
    mocks.spawn.mockImplementation(() => {
      const process = child(null); queueMicrotask(() => {
        process.emit("error", Object.assign(new Error("private permission failure"), { code: "EACCES" })); process.emit("close", -2);
      }); return process;
    });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "PYTHON_UNAVAILABLE" });
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });
  it.each([
    { code: "INVALID_INPUT", status: 400, message: "준비 시간을 확인해 주세요." },
    { code: "SEARCH_LIMIT", status: 422, message: "탐색 한도를 넘었습니다." },
  ])("preserves a known Python error: $code", async ({ code, status, message }) => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => complete(process, { error: { code, message } })); return process; });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code, status, message });
  });
  it("never accepts partial results from a failed process or leaks its stderr", async () => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => {
      process.stderr.emit("data", Buffer.from("SECRET private traceback")); complete(process, { result: result() }, 1);
    }); return process; });
    const outcome = await runPythonOptimizer(input).catch(error => error);
    expect(outcome).toBeInstanceOf(PythonOptimizerError); expect(outcome.code).toBe("OPTIMIZATION_FAILED");
    expect(outcome.message).not.toContain("SECRET");
  });
  it.each([
    () => ({ result: { ...result(), recommendedIds: ["uncompared"] } }),
    () => ({ result: { ...result(), recommendedIds: ["a", "a"] } }),
    () => ({ result: { ...result(), totalScore: 999 } }),
    () => ({ result: { ...result(), totalHours: 1 } }),
    () => ({ result: { ...result(), stats: { visitedNodes: 0, prunedNodes: 0 } } }),
    () => ({ result: { ...result(), checkpoints: [] } }),
    () => ({ result: { ...result(), checkpoints: [{ ...result().checkpoints[0], capacityHours: 1 }] } }),
    () => ({ result: { ...result(), excluded: [{ id: "a", reason: "lower-total-score" }] } }),
    () => ({ error: { code: "INTERNAL", message: "private internals" } }),
    () => ({ result: { ...result(), recommendedIds: [], totalScore: 0, totalHours: 0, excluded: [{ id: "a", reason: ["lower-total-score"] }], checkpoints: [{ ...result().checkpoints[0], requiredHours: 0 }] } }),
    () => ({ result: null }),
  ])("rejects malformed or inconsistent Python output", async payload => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => complete(process, payload())); return process; });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "OPTIMIZATION_FAILED", status: 500 });
  });
  it("rejects extra stdout logging instead of treating it as an optimal result", async () => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => {
      process.stdout.emit("data", Buffer.from("debug log\n")); complete(process);
    }); return process; });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "OPTIMIZATION_FAILED" });
  });
  it.each(["stdout", "stderr"] as const)("bounds %s and kills the process", async stream => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => process[stream].emit("data", Buffer.alloc((stream === "stdout" ? MAX_OPTIMIZER_STDOUT_BYTES : MAX_OPTIMIZER_STDERR_BYTES) + 1))); return process; });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "OPTIMIZATION_FAILED" });
    expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
  });
  it("kills a timed-out process and releases its execution slot after close", async () => {
    vi.useFakeTimers(); mocks.spawn.mockImplementation(() => child());
    const request = runPythonOptimizer(input);
    const checked = expect(request).rejects.toMatchObject({ code: "OPTIMIZATION_TIMEOUT", status: 504 });
    await vi.advanceTimersByTimeAsync(OPTIMIZER_TIMEOUT_MS);
    await checked; expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
    vi.useRealTimers(); mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => complete(process)); return process; });
    expect(await runPythonOptimizer(input)).toEqual(result());
  });
  it("does not spawn for a pre-aborted request", async () => {
    const controller = new AbortController(); controller.abort();
    await expect(runPythonOptimizer(input, controller.signal)).rejects.toMatchObject({ code: "REQUEST_ABORTED", status: 499 });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("kills an aborted process and removes the abort listener", async () => {
    mocks.spawn.mockImplementation(() => child()); const controller = new AbortController();
    const request = runPythonOptimizer(input, controller.signal);
    const checked = expect(request).rejects.toMatchObject({ code: "REQUEST_ABORTED", status: 499 });
    controller.abort(); await checked;
    expect(children[0].kill).toHaveBeenCalledWith("SIGKILL"); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(children[0].listenerCount("error")).toBe(0);
  });
  it("handles stdin failure as a bounded failed computation", async () => {
    mocks.spawn.mockImplementation(() => { const process = child(); queueMicrotask(() => process.stdin.emit("error", new Error("private pipe failure"))); return process; });
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "OPTIMIZATION_FAILED" });
    expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
  });
  it("limits concurrent children and makes capacity available after close", async () => {
    mocks.spawn.mockImplementation(() => child());
    const first = runPythonOptimizer(input), second = runPythonOptimizer(input);
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "BUSY", status: 429 });
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    complete(children[0]); await first;
    const third = runPythonOptimizer(input); expect(mocks.spawn).toHaveBeenCalledTimes(3);
    complete(children[1]); complete(children[2]); await Promise.all([second, third]);
  });
  it("reserves a killed child's slot until the operating system reports close", async () => {
    mocks.spawn.mockImplementation(() => child()); const controller = new AbortController();
    const first = runPythonOptimizer(input, controller.signal);
    children[0].kill.mockImplementation(() => true); // Delayed operating-system exit.
    const checked = expect(first).rejects.toMatchObject({ code: "REQUEST_ABORTED" }); controller.abort(); await checked;
    const second = runPythonOptimizer(input);
    await expect(runPythonOptimizer(input)).rejects.toMatchObject({ code: "BUSY" });
    children[0].emit("close", null);
    const third = runPythonOptimizer(input); expect(mocks.spawn).toHaveBeenCalledTimes(3);
    complete(children[1]); complete(children[2]); await Promise.all([second, third]);
  });
  it("bounds serialized input and rejects circular values before spawning", async () => {
    await expect(runPythonOptimizer({ ...input, candidates: [{ ...input.candidates[0], company: "x".repeat(MAX_OPTIMIZER_INPUT_BYTES) }] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const circular: Record<string, unknown> = {}; circular.self = circular;
    await expect(runPythonOptimizer(circular as unknown as OptimizationInput)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
