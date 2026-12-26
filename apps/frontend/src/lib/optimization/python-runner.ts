import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { isDate, isTime } from "../dates";
import type { OptimizationInput, OptimizationResult } from "./types";

export const OPTIMIZER_TIMEOUT_MS = 20_000;
export const MAX_OPTIMIZER_STDOUT_BYTES = 512 * 1024;
export const MAX_OPTIMIZER_STDERR_BYTES = 16 * 1024;
export const MAX_OPTIMIZER_INPUT_BYTES = 512 * 1024;
export const MAX_CONCURRENT_OPTIMIZATIONS = 2;
export class PythonOptimizerError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) {
    super(message); this.name = "PythonOptimizerError";
  }
}
const unavailable = () => new PythonOptimizerError("PYTHON_UNAVAILABLE", "Python 3.11 이상을 설치하거나 PYTHON_EXECUTABLE에 Python 실행 파일 경로를 설정해 주세요.", 503);
const failed = () => new PythonOptimizerError("OPTIMIZATION_FAILED", "Python 계산을 완료하지 못했습니다. 실행 환경을 확인한 뒤 다시 시도해 주세요.", 500);
const aborted = () => new PythonOptimizerError("REQUEST_ABORTED", "비교 계산이 취소되었습니다.", 499);
const timedOut = () => new PythonOptimizerError("OPTIMIZATION_TIMEOUT", "정확한 계산의 제한 시간을 초과했습니다. 비교 대상을 줄여 다시 시도해 주세요.", 504);
class MissingExecutable extends Error {}
let active = 0;
function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function nonnegative(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value >= 0; }
function integer(value: unknown): value is number { return nonnegative(value) && Number.isSafeInteger(value); }
function sameHours(actual: number, minutes: number): boolean { return Math.abs(actual - minutes / 60) <= 1e-9; }

/** Validate the transport and basic result invariants without running a second solver. */
function validResult(value: unknown, input: OptimizationInput): value is OptimizationResult {
  if (!object(value) || !Array.isArray(value.recommendedIds) || !Array.isArray(value.excluded) || !Array.isArray(value.checkpoints)
    || !integer(value.totalScore) || !nonnegative(value.totalHours) || !object(value.stats)
    || !integer(value.stats.visitedNodes) || value.stats.visitedNodes < 1 || !integer(value.stats.prunedNodes)) return false;
  const candidates = new Map(input.candidates.map(job => [job.id, job]));
  const chosen = new Set<string>();
  let score = 0, minutes = 0;
  for (const id of value.recommendedIds) {
    if (typeof id !== "string" || chosen.has(id) || !candidates.has(id)) return false;
    chosen.add(id); const job = candidates.get(id)!;
    score += job.priorityScore; minutes += Math.round(job.estimatedHours * 60);
  }
  if (score !== value.totalScore || !sameHours(value.totalHours, minutes)) return false;
  const seen = new Set(chosen);
  for (const item of value.excluded) {
    if (!object(item) || typeof item.id !== "string" || seen.has(item.id) || !candidates.has(item.id)
      || typeof item.reason !== "string" || !["deadline-passed", "insufficient-time", "lower-total-score"].includes(item.reason)) return false;
    seen.add(item.id);
  }
  if (seen.size !== candidates.size) return false;
  const cutoffs = [...new Set(input.candidates.map(job => `${job.deadlineDate}T${job.deadlineTime ?? "00:00"}`))].sort();
  if (value.checkpoints.length !== cutoffs.length) return false;
  let previousCapacity = 0;
  for (let index = 0; index < value.checkpoints.length; index++) {
    const point: unknown = value.checkpoints[index];
    if (!object(point) || !isDate(point.deadlineDate) || (point.deadlineTime !== null && !isTime(point.deadlineTime))
      || !nonnegative(point.capacityHours) || !nonnegative(point.requiredHours) || !nonnegative(point.allRequiredHours)) return false;
    const cutoff = `${point.deadlineDate}T${point.deadlineTime ?? "00:00"}`;
    if (cutoff !== cutoffs[index] || point.capacityHours < previousCapacity || point.requiredHours > point.capacityHours + 1e-9) return false;
    let required = 0, all = 0;
    for (const job of input.candidates) if (`${job.deadlineDate}T${job.deadlineTime ?? "00:00"}` <= cutoff) {
      const work = Math.round(job.estimatedHours * 60); all += work;
      if (chosen.has(job.id)) required += work;
    }
    if (!sameHours(point.requiredHours, required) || !sameHours(point.allRequiredHours, all)) return false;
    previousCapacity = point.capacityHours;
  }
  return true;
}

interface Command { executable: string; prefix: string[] }
function commands(): Command[] {
  const configured = process.env.PYTHON_EXECUTABLE?.trim();
  if (configured) return [{ executable: configured, prefix: [] }];
  return process.platform === "win32"
    ? [{ executable: "python", prefix: [] }, { executable: "py", prefix: ["-3"] }]
    : [{ executable: "python3", prefix: [] }, { executable: "python", prefix: [] }];
}
function invoke(command: Command, serialized: string, input: OptimizationInput, signal: AbortSignal | undefined,
  deadline: number, holdSlot: () => void, releaseSlot: () => void): Promise<OptimizationResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      // Paths/arguments are fixed server configuration; job data is sent only on stdin.
      child = spawn(command.executable, [...command.prefix, "-I", "-X", "utf8", "-u", join(process.cwd(), "..", "..", "services", "optimizer", "optimizer.py")], {
        cwd: process.cwd(), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      reject((error as NodeJS.ErrnoException)?.code === "ENOENT" ? new MissingExecutable() : unavailable()); return;
    }
    const chunks: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, settled = false, closed = false, terminating = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelWait = () => { if (timer) clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    const cleanup = () => {
      cancelWait(); child.stdout.removeListener("data", onStdout); child.stderr.removeListener("data", onStderr);
      child.stdin.removeListener("error", onStdinError); child.removeListener("error", onError); child.removeListener("close", onClose);
    };
    const fail = (error: Error, kill = true) => {
      if (settled) return;
      settled = true; cancelWait();
      if (kill && child.pid !== undefined && !closed) {
        terminating = true; holdSlot();
        try { child.kill("SIGKILL"); } catch { /* Keep this slot reserved until the process really closes. */ }
      }
      reject(error);
    };
    function onAbort() { fail(aborted()); }
    function onStdinError() { fail(failed()); }
    function onError(error: NodeJS.ErrnoException) {
      fail(error.code === "ENOENT" && child.pid === undefined ? new MissingExecutable() : child.pid === undefined ? unavailable() : failed(), child.pid !== undefined);
    }
    function onStdout(chunk: Buffer | string) {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buffer.length;
      if (stdoutBytes > MAX_OPTIMIZER_STDOUT_BYTES) { fail(failed()); return; }
      chunks.push(buffer);
    }
    function onStderr(chunk: Buffer | string) {
      if (settled) return;
      stderrBytes += Buffer.byteLength(chunk);
      if (stderrBytes > MAX_OPTIMIZER_STDERR_BYTES) fail(failed());
    }
    function onClose(code: number | null) {
      closed = true; cleanup();
      if (terminating) releaseSlot();
      if (settled) return;
      settled = true;
      if (code !== 0) { reject(failed()); return; }
      try {
        const payload: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!object(payload)) throw new Error("protocol");
        if (object(payload.error)) {
          const error = payload.error;
          if (typeof error.message !== "string" || error.message.length > 1000) throw new Error("protocol");
          if (error.code === "INVALID_INPUT") { reject(new PythonOptimizerError("INVALID_INPUT", error.message, 400)); return; }
          if (error.code === "SEARCH_LIMIT") { reject(new PythonOptimizerError("SEARCH_LIMIT", error.message, 422)); return; }
          throw new Error("protocol");
        }
        if (!validResult(payload.result, input)) throw new Error("protocol");
        resolve(payload.result);
      } catch { reject(failed()); }
    }
    child.stdout.on("data", onStdout); child.stderr.on("data", onStderr);
    child.stdin.on("error", onStdinError); child.on("error", onError); child.on("close", onClose);
    timer = setTimeout(() => fail(timedOut()), Math.max(1, deadline - Date.now()));
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    try { child.stdin.end(serialized, "utf8"); } catch { fail(failed()); }
  });
}

/** Start one isolated Python computation; this never executes a shell or browser code. */
export async function runPythonOptimizer(input: OptimizationInput, signal?: AbortSignal): Promise<OptimizationResult> {
  if (signal?.aborted) throw aborted();
  let serialized: string;
  try { serialized = JSON.stringify(input); }
  catch { throw new PythonOptimizerError("INVALID_INPUT", "비교 입력을 JSON으로 변환할 수 없습니다.", 400); }
  if (typeof serialized !== "string" || Buffer.byteLength(serialized) > MAX_OPTIMIZER_INPUT_BYTES) throw new PythonOptimizerError("INVALID_INPUT", "비교 입력이 너무 크거나 올바르지 않습니다.", 400);
  if (active >= MAX_CONCURRENT_OPTIMIZATIONS) throw new PythonOptimizerError("BUSY", "다른 비교 계산이 진행 중입니다. 잠시 후 다시 시도해 주세요.", 429);
  active++;
  let released = false, pendingClose = false;
  const release = () => { if (!released) { released = true; active--; } };
  const deadline = Date.now() + OPTIMIZER_TIMEOUT_MS;
  try {
    for (const command of commands()) {
      if (signal?.aborted) throw aborted();
      if (Date.now() >= deadline) throw timedOut();
      try { return await invoke(command, serialized, input, signal, deadline, () => { pendingClose = true; }, release); }
      catch (error) { if (!(error instanceof MissingExecutable)) throw error; }
    }
    throw unavailable();
  } finally {
    // A timed-out/aborted child must release its slot only after actual process exit.
    if (!pendingClose) release();
  }
}
