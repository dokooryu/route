import { daysUntil, isDate } from "../dates";
import type { Job } from "../model";

export interface DeadlineGroup {
  id: string;
  startDate: string;
  endDate: string;
  jobs: Job[];
}

function upcomingJobs(jobs: Job[], today: string): Job[] {
  if (!isDate(today)) throw new Error("기준 날짜를 확인해 주세요.");
  return jobs.filter(job => job.deadlineStatus === "scheduled" && isDate(job.deadlineDate) && job.deadlineDate! >= today)
    .sort((a, b) => a.deadlineDate!.localeCompare(b.deadlineDate!)
      || (a.deadlineTime ?? "99:99").localeCompare(b.deadlineTime ?? "99:99")
      || a.id.localeCompare(b.id));
}

/** Selection suggestions only; this function never runs an optimization. */
export function filterClosingJobs(jobs: Job[], today: string, withinDays: 3 | 7 | 14): Job[] {
  if (![3, 7, 14].includes(withinDays)) throw new Error("마감 필터 범위를 확인해 주세요.");
  return upcomingJobs(jobs, today).filter(job => daysUntil(job.deadlineDate!, today) <= withinDays);
}

/** Anchor each group at its earliest date so chains cannot exceed maxGapDays. */
export function groupNearbyDeadlines(jobs: Job[], today: string, maxGapDays: 1 | 3 | 7): DeadlineGroup[] {
  if (![1, 3, 7].includes(maxGapDays)) throw new Error("그룹의 마감일 차이를 확인해 주세요.");
  const groups: DeadlineGroup[] = [];
  for (const job of upcomingJobs(jobs, today)) {
    const date = job.deadlineDate!;
    const previous = groups.at(-1);
    if (previous && daysUntil(date, previous.startDate) <= maxGapDays) {
      previous.jobs.push(job);
      previous.endDate = date;
    } else {
      groups.push({ id: `deadline-group:${date}`, startDate: date, endDate: date, jobs: [job] });
    }
  }
  return groups;
}