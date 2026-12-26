// Historical TypeScript oracle for migration regression tests only. Production calculations run in Python.
import { isDate, isTime, seoulToday } from "@/lib/dates";

export interface OptimizeCandidate {
  id: string;
  company: string;
  position: string;
  deadlineDate: string;
  deadlineTime: string | null;
  estimatedHours: number;
  priorityScore: number;
}
export interface OptimizeOptions {
  now: Date;
  dailyAvailableHours: number;
  todayRemainingHours: number;
  maxNodes?: number;
}
export type ExclusionReason = "deadline-passed" | "insufficient-time" | "lower-total-score";
export interface DeadlineCheckpoint {
  deadlineDate: string;
  deadlineTime: string | null;
  capacityHours: number;
  requiredHours: number;
  allRequiredHours: number;
}
export interface OptimizationResult {
  recommendedIds: string[];
  excluded: Array<{ id: string; reason: ExclusionReason }>;
  totalScore: number;
  totalHours: number;
  checkpoints: DeadlineCheckpoint[];
  stats: { visitedNodes: number; prunedNodes: number };
}
export class OptimizationError extends Error {
  constructor(public readonly code: "INVALID_INPUT" | "SEARCH_LIMIT", message: string) {
    super(message);
    this.name = "OptimizationError";
  }
}
const MINUTE = 60_000;
const DAY = 86_400_000;
function fail(message: string): never { throw new OptimizationError("INVALID_INPUT", message); }
function minutes(hours: number, name: string, positive = false): number {
  const value = hours * 60;
  if (!Number.isFinite(hours) || hours < 0 || (positive && (hours <= 0 || Math.round(value) < 1))
    || !Number.isSafeInteger(Math.round(value)) || Math.abs(value - Math.round(value)) > 1e-7) {
    fail(`${name}은 분 단위의 ${positive ? "양수" : "0 이상인 수"}로 입력해주세요.`);
  }
  return Math.round(value);
}
interface Prepared extends OptimizeCandidate { minutes: number; score: number; deadline: number; capacity: number }

/**
 * Exact include/exclude Branch & Bound. Work can be split between days (EDF).
 * Availability is a daily budget usable before each cutoff, not a fixed work shift.
 * Missing deadline times keep null: completion is required BEFORE that date begins.
 * No account, network, storage, React, or machine-local timezone is involved.
 */
export function optimizeJobs(candidates: readonly OptimizeCandidate[], options: OptimizeOptions): OptimizationResult {
  if (!(options.now instanceof Date) || !Number.isFinite(options.now.getTime())) fail("계산 시각이 올바르지 않습니다.");
  const daily = minutes(options.dailyAvailableHours, "하루 가용 시간");
  const today = minutes(options.todayRemainingHours, "오늘 남은 시간");
  if (daily > 1440 || today > 1440) fail("하루 가용 시간과 오늘 남은 시간은 24시간 이하여야 합니다.");
  const limit = options.maxNodes ?? 1_000_000;
  if (!Number.isSafeInteger(limit) || limit < 1) fail("탐색 한도가 올바르지 않습니다.");
  if (candidates.length > 200) throw new OptimizationError("SEARCH_LIMIT", "한 번에 비교하는 공고를 200개 이하로 줄여주세요.");
  // Round up the current instant so incomplete minutes never create extra capacity.
  const instant = options.now.getTime();
  const now = Math.ceil(instant / MINUTE) * MINUTE;
  const dayStart = Date.parse(`${seoulToday(options.now)}T00:00:00+09:00`);
  function capacity(deadline: number): number {
    if (deadline <= now) return 0;
    const deadlineStart = Math.floor((deadline + 9 * 60 * MINUTE) / DAY) * DAY - 9 * 60 * MINUTE;
    if (deadlineStart === dayStart) return Math.min(today, (deadline - now) / MINUTE);
    const fullDays = (deadlineStart - dayStart) / DAY - 1;
    return Math.min(today, Math.max(0, (dayStart + DAY - now) / MINUTE))
      + fullDays * daily + Math.min(daily, (deadline - deadlineStart) / MINUTE);
  }
  const ids = new Set<string>();
  let totalScore = 0;
  const prepared = candidates.map((job): Prepared => {
    if (!job.id || ids.has(job.id)) fail("비교 공고 ID가 비어 있거나 중복되었습니다.");
    ids.add(job.id);
    if (!isDate(job.deadlineDate) || (job.deadlineTime !== null && !isTime(job.deadlineTime))) fail("확정된 마감일과 올바른 마감 시간이 필요합니다.");
    const work = minutes(job.estimatedHours, "준비 시간", true);
    if (!Number.isSafeInteger(job.priorityScore) || job.priorityScore < 0) fail("우선순위 점수는 0 이상의 안전한 정수여야 합니다.");
    totalScore += job.priorityScore;
    if (!Number.isSafeInteger(totalScore)) fail("점수 합계가 너무 큽니다.");
    const deadline = Date.parse(`${job.deadlineDate}T${job.deadlineTime ?? "00:00"}:00+09:00`);
    return { ...job, minutes: work, score: job.priorityScore, deadline, capacity: capacity(deadline) };
  });
  const deadlines = [...prepared].sort((a, b) => a.deadline - b.deadline || a.id.localeCompare(b.id));
  // Individual impossibility and zero-score jobs cannot improve the tie-breaker.
  // Density is ONLY branch ordering / a fractional relaxation, never the answer.
  const search = prepared.filter(job => job.deadline > instant && job.minutes <= job.capacity && job.score > 0)
    .sort((a, b) => {
      const left = BigInt(a.score) * BigInt(b.minutes);
      const right = BigInt(b.score) * BigInt(a.minutes);
      return left === right ? a.id.localeCompare(b.id) : left > right ? -1 : 1;
    });
  const horizon = Math.max(0, ...search.map(job => job.capacity));
  const suffix = Array<number>(search.length + 1).fill(0);
  for (let i = search.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + search[i].score;
  let bestScore = 0;
  let bestMinutes = 0;
  let bestIds: string[] = [];
  let visitedNodes = 0;
  let prunedNodes = 0;
  const selected = new Set<string>();
  function feasible(): boolean {
    let required = 0;
    for (const job of deadlines) {
      if (selected.has(job.id)) required += job.minutes;
      if (required > job.capacity) return false;
    }
    return true;
  }
  function record(score: number, work: number): void {
    if (score < bestScore || (score === bestScore && work > bestMinutes)) return;
    const sortedIds = [...selected].sort();
    if (score > bestScore || work < bestMinutes || sortedIds.join("\u0000") < bestIds.join("\u0000")) {
      bestScore = score; bestMinutes = work; bestIds = sortedIds;
    }
  }
  function upperBound(index: number, work: number, score: number): number {
    let remaining = horizon - work;
    let bound = score;
    for (let i = index; i < search.length && remaining > 0; i++) {
      const job = search[i];
      if (job.minutes <= remaining) { remaining -= job.minutes; bound += job.score; }
      else {
        // Exact integer ceiling of the fractional item avoids an unsafe float bound.
        const numerator = BigInt(job.score) * BigInt(remaining);
        bound += Number((numerator + BigInt(job.minutes) - 1n) / BigInt(job.minutes));
        break;
      }
    }
    return bound;
  }
  function visit(index: number, work: number, score: number): void {
    if (++visitedNodes > limit) throw new OptimizationError("SEARCH_LIMIT", "정확한 계산을 위한 탐색 한도를 넘었습니다. 비교 공고 수를 줄여 다시 계산해주세요.");
    record(score, work);
    if (index === search.length) return;
    const optimistic = Math.min(score + suffix[index], upperBound(index, work, score));
    if (optimistic < bestScore || (optimistic === bestScore && work >= bestMinutes)) { prunedNodes++; return; }
    const job = search[index];
    selected.add(job.id);
    if (feasible()) visit(index + 1, work + job.minutes, score + job.score);
    else prunedNodes++;
    selected.delete(job.id);
    visit(index + 1, work, score);
  }
  visit(0, 0, 0);
  const recommended = new Set(bestIds);
  let required = 0;
  let allRequired = 0;
  const checkpoints: DeadlineCheckpoint[] = [];
  for (let i = 0; i < deadlines.length; i++) {
    const job = deadlines[i];
    allRequired += job.minutes;
    if (recommended.has(job.id)) required += job.minutes;
    if (deadlines[i + 1]?.deadline === job.deadline) continue;
    checkpoints.push({ deadlineDate: job.deadlineDate, deadlineTime: job.deadlineTime,
      capacityHours: job.capacity / 60, requiredHours: required / 60, allRequiredHours: allRequired / 60 });
  }
  return {
    recommendedIds: bestIds,
    excluded: prepared.filter(job => !recommended.has(job.id)).map(job => ({ id: job.id,
      reason: job.deadline <= instant ? "deadline-passed" : job.minutes > job.capacity ? "insufficient-time" : "lower-total-score" })),
    totalScore: bestScore, totalHours: bestMinutes / 60, checkpoints,
    stats: { visitedNodes, prunedNodes },
  };
}