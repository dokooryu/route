import { isDate, isTime } from "./dates";
import type { Job, JobDraft } from "./model";
import { validatedSourceUrl } from "./url";
export function validateDraft(input: JobDraft): JobDraft {
  const company = input.company.trim();
  const position = input.position.trim();
  if (!company || !position) throw new Error("기업명과 직무를 모두 입력해 주세요.");
  if (company.length > 160 || position.length > 240) throw new Error("기업명은 160자, 직무는 240자 이내로 입력해 주세요.");
  if (!["scheduled", "rolling", "unknown"].includes(input.deadlineStatus)) throw new Error("마감 상태를 확인해 주세요.");
  const scheduled = input.deadlineStatus === "scheduled";
  if (scheduled && !isDate(input.deadlineDate)) throw new Error("정확한 마감일을 입력해 주세요.");
  if (scheduled && input.deadlineTime !== null && !isTime(input.deadlineTime)) throw new Error("마감 시간을 확인해 주세요.");
  const preparation = validatePreparation(input);
  return { ...preparation, company, position, sourceUrl: validatedSourceUrl(input.sourceUrl),
    deadlineStatus: input.deadlineStatus,
    deadlineDate: scheduled ? input.deadlineDate : null,
    deadlineTime: scheduled ? input.deadlineTime : null };
}
export function isStoredJob(value: unknown): value is Job {
  if (!value || typeof value !== "object") return false;
  const v = value as Job;
  if (typeof v.id !== "string" || !v.id || typeof v.company !== "string" || typeof v.position !== "string" || typeof v.sourceUrl !== "string") return false;
  if (!v.createdAt || !v.updatedAt || Number.isNaN(Date.parse(v.createdAt)) || Number.isNaN(Date.parse(v.updatedAt))) return false;
  if (v.deadlineStatus !== "scheduled" && (v.deadlineDate !== null || v.deadlineTime !== null)) return false;
  try { validateDraft(v); return true; } catch { return false; }
}

export function validatePreparation(input: Pick<JobDraft, "estimatedHours" | "priorityScore">): Pick<JobDraft, "estimatedHours" | "priorityScore"> {
  const result: Pick<JobDraft, "estimatedHours" | "priorityScore"> = {};
  if (input.estimatedHours !== undefined) {
    const hours = input.estimatedHours;
    if (hours !== null && (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0 || Math.round(hours * 60) < 1 || !Number.isSafeInteger(Math.round(hours * 60)) || Math.abs(hours * 60 - Math.round(hours * 60)) > 1e-7)) {
      throw new Error("준비 시간은 1분 단위의 양수로 입력해 주세요.");
    }
    result.estimatedHours = hours;
  }
  if (input.priorityScore !== undefined) {
    const score = input.priorityScore;
    if (score !== null && (typeof score !== "number" || !Number.isSafeInteger(score) || score < 0)) throw new Error("우선순위 점수는 0 이상의 정수로 입력해 주세요.");
    result.priorityScore = score;
  }
  return result;
}