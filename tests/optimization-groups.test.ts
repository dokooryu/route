import { describe, expect, it } from "vitest";
import type { Job } from "@/lib/model";
import { filterClosingJobs, groupNearbyDeadlines } from "@/lib/optimization/groups";

const job = (id: string, date: string | null, time: string | null = null, status: Job["deadlineStatus"] = "scheduled"): Job => ({
  id, company: id, position: "개발자", deadlineDate: date, deadlineTime: time,
  deadlineStatus: status, sourceUrl: `https://example.com/jobs/${id}`,
  createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
});
const ids = (jobs: Job[]) => jobs.map(j => j.id);

describe("closing deadline suggestions", () => {
  const today = "2026-10-31";
  it("includes D0 through the chosen boundary across a month change", () => {
    const jobs = [job("outside", "2026-11-04"), job("edge", "2026-11-03"), job("today", today), job("past", "2026-10-30")];
    expect(ids(filterClosingJobs(jobs, today, 3))).toEqual(["today", "edge"]);
  });
  it("supports all three windows with inclusive end dates", () => {
    const jobs = [job("d7", "2026-11-07"), job("d14", "2026-11-14"), job("d15", "2026-11-15")];
    expect(ids(filterClosingJobs(jobs, today, 3))).toEqual([]);
    expect(ids(filterClosingJobs(jobs, today, 7))).toEqual(["d7"]);
    expect(ids(filterClosingJobs(jobs, today, 14))).toEqual(["d7", "d14"]);
  });
  it("ignores rolling, unknown and malformed dates", () => {
    const jobs = [job("rolling", null, null, "rolling"), job("unknown", null, null, "unknown"), job("bad", "2026-11-31"), job("ok", "2026-11-01")];
    expect(ids(filterClosingJobs(jobs, today, 14))).toEqual(["ok"]);
    expect(groupNearbyDeadlines(jobs, today, 7).flatMap(g => ids(g.jobs))).toEqual(["ok"]);
  });
  it("sorts by date, then time, then id and preserves the input", () => {
    const jobs = [job("z", today), job("b", today, "09:00"), job("a", today, "09:00"), job("next", "2026-11-01", "00:00")];
    const before = JSON.stringify(jobs);
    expect(ids(filterClosingJobs(jobs, today, 3))).toEqual(["a", "b", "z", "next"]);
    expect(JSON.stringify(jobs)).toBe(before);
  });
});

describe("nearby deadline groups", () => {
  const today = "2026-10-31";
  it("keeps every job on the same date in one group regardless of its time", () => {
    const groups = groupNearbyDeadlines([job("c", "2026-11-03"), job("b", today, "23:00"), job("a", today, "08:00")], today, 1);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ startDate: today, endDate: today });
    expect(ids(groups[0].jobs)).toEqual(["a", "b"]);
  });
  it("does not chain adjacent dates beyond the selected overall span", () => {
    const groups = groupNearbyDeadlines([job("c", "2026-11-02"), job("a", today), job("b", "2026-11-01")], today, 1);
    expect(groups.map(g => ids(g.jobs))).toEqual([["a", "b"], ["c"]]);
    expect(groups[0].endDate).toBe("2026-11-01");
  });
  it("allows exactly three and seven days but starts a new group beyond the boundary", () => {
    const jobs = [job("a", today), job("b", "2026-11-03"), job("c", "2026-11-07"), job("d", "2026-11-08")];
    expect(groupNearbyDeadlines(jobs, today, 3).map(g => ids(g.jobs))).toEqual([["a", "b"], ["c", "d"]]);
    expect(groupNearbyDeadlines(jobs, today, 7).map(g => ids(g.jobs))).toEqual([["a", "b", "c"], ["d"]]);
  });
  it("uses day differences correctly over year and leap-day boundaries", () => {
    expect(groupNearbyDeadlines([job("a", "2026-12-31"), job("b", "2027-01-01")], "2026-12-31", 1)).toHaveLength(1);
    expect(groupNearbyDeadlines([job("a", "2028-02-28"), job("b", "2028-03-01")], "2028-02-28", 1)).toHaveLength(2);
  });
  it("is deterministic, includes singleton suggestions and does not mutate data", () => {
    const jobs = [job("b", "2026-11-10"), job("a", today)];
    const before = JSON.stringify(jobs);
    const groups = groupNearbyDeadlines(jobs, today, 1);
    expect(groups.map(g => g.id)).toEqual([`deadline-group:${today}`, "deadline-group:2026-11-10"]);
    expect(groups.map(g => g.jobs.length)).toEqual([1, 1]);
    expect(JSON.stringify(jobs)).toBe(before);
    expect(groupNearbyDeadlines([], today, 7)).toEqual([]);
  });
  it("rejects an invalid reference date", () => {
    expect(() => filterClosingJobs([], "invalid", 7)).toThrow("기준 날짜");
    expect(() => groupNearbyDeadlines([], "2026-02-30", 3)).toThrow("기준 날짜");
  });
});