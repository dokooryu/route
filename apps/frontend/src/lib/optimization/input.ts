import { isDate, isTime } from "../dates";
import type { OptimizationInput, OptimizeCandidate } from "./types";
export class OptimizationInputError extends Error {}
function invalid(message: string): never { throw new OptimizationInputError(message); }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid("지원하지 않는 계산 입력이 포함되어 있습니다.");
}
function hours(value: unknown, label: string, positive: boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 60))
    || Math.abs(value * 60 - Math.round(value * 60)) > 1e-7 || (positive && Math.round(value * 60) < 1)) invalid(`${label}은 1분 단위의 ${positive ? "양수" : "0 이상인 수"}로 입력해 주세요.`);
  return value;
}
export function validateOptimizationInput(value: unknown): OptimizationInput {
  if (!record(value)) invalid("계산 입력 형식을 확인해 주세요.");
  keys(value, ["candidates", "options"]);
  if (!Array.isArray(value.candidates) || value.candidates.length < 2 || value.candidates.length > 200) invalid("비교할 공고를 2개 이상, 200개 이하로 선택해 주세요.");
  if (!record(value.options)) invalid("가용 시간과 계산 기준 시각을 확인해 주세요.");
  const options = value.options;
  keys(options, ["now", "dailyAvailableHours", "todayRemainingHours"]);
  if (typeof options.now !== "string" || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(options.now)
    || !isDate(options.now.slice(0, 10)) || !Number.isFinite(Date.parse(options.now))) invalid("시간대가 포함된 정확한 계산 기준 시각이 필요합니다.");
  const dailyAvailableHours = hours(options.dailyAvailableHours, "하루 가용 시간", false);
  const todayRemainingHours = hours(options.todayRemainingHours, "오늘 남은 시간", false);
  if (dailyAvailableHours > 24 || todayRemainingHours > 24) invalid("하루 가용 시간과 오늘 남은 시간은 24시간 이하여야 합니다.");
  const ids = new Set<string>();
  let scoreSum = 0;
  let workSum = 0;
  const candidates: OptimizeCandidate[] = value.candidates.map(raw => {
    if (!record(raw)) invalid("공고 입력 형식을 확인해 주세요.");
    keys(raw, ["id", "company", "position", "deadlineDate", "deadlineTime", "estimatedHours", "priorityScore"]);
    if (typeof raw.id !== "string" || !raw.id.trim() || raw.id.length > 128 || raw.id.includes("\u0000") || ids.has(raw.id)) invalid("비교 공고 ID가 비어 있거나 중복되었습니다.");
    ids.add(raw.id);
    if (typeof raw.company !== "string" || !raw.company.trim() || raw.company.length > 160
      || typeof raw.position !== "string" || !raw.position.trim() || raw.position.length > 240) invalid("공고의 기업명과 직무를 확인해 주세요.");
    if (!isDate(raw.deadlineDate) || (raw.deadlineTime !== null && !isTime(raw.deadlineTime))) invalid("확정된 마감일과 올바른 마감 시간이 필요합니다.");
    const estimatedHours = hours(raw.estimatedHours, "준비 시간", true);
    workSum += Math.round(estimatedHours * 60);
    if (!Number.isSafeInteger(workSum)) invalid("준비 시간 합계가 너무 큽니다.");
    if (typeof raw.priorityScore !== "number" || !Number.isSafeInteger(raw.priorityScore) || raw.priorityScore < 0) invalid("우선순위 점수는 0 이상의 정수여야 합니다.");
    scoreSum += raw.priorityScore;
    if (!Number.isSafeInteger(scoreSum)) invalid("점수 합계가 너무 큽니다.");
    return { id: raw.id, company: raw.company, position: raw.position, deadlineDate: raw.deadlineDate as string, deadlineTime: raw.deadlineTime as string | null, estimatedHours, priorityScore: raw.priorityScore };
  });
  return { candidates, options: { now: options.now, dailyAvailableHours, todayRemainingHours } };
}