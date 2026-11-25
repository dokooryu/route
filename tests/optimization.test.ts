import { describe, expect, it } from "vitest";
import { OptimizationError, optimizeJobs, type OptimizeCandidate } from "@/lib/optimization/solver";

const now = new Date("2026-10-31T15:30:00+09:00");
function job(id: string, hours: number, score: number, date = "2026-11-01", time: string | null = "12:00"): OptimizeCandidate {
  return { id, company: id, position: "개발자", deadlineDate: date, deadlineTime: time, estimatedHours: hours, priorityScore: score };
}
const options = { now, dailyAvailableHours: 4, todayRemainingHours: 2 };

describe("exact deadline-constrained Branch & Bound", () => {
  it("finds the combination a score/density greedy choice misses", () => {
    const result = optimizeJobs([job("a", 4, 7), job("b", 3, 5), job("c", 3, 5)], options);
    expect(result.recommendedIds).toEqual(["b", "c"]);
    expect(result.totalScore).toBe(10);
    expect(result.totalHours).toBe(6);
    expect(result.stats.prunedNodes).toBeGreaterThan(0);
    expect(result.excluded).toEqual([{ id: "a", reason: "lower-total-score" }]);
  });

  it("checks every deadline prefix, not only the final time budget", () => {
    const result = optimizeJobs([
      job("early-a", 2, 8, "2026-10-31", "19:00"),
      job("early-b", 2, 9, "2026-10-31", "19:00"),
      job("late", 2, 7),
    ], { ...options, todayRemainingHours: 3, dailyAvailableHours: 3 });
    expect(result.recommendedIds).toEqual(["early-b", "late"]);
    expect(result.totalScore).toBe(16);
    expect(result.checkpoints).toEqual([
      { deadlineDate: "2026-10-31", deadlineTime: "19:00", capacityHours: 3, requiredHours: 2, allRequiredHours: 4 },
      { deadlineDate: "2026-11-01", deadlineTime: "12:00", capacityHours: 6, requiredHours: 4, allRequiredHours: 6 },
    ]);
  });

  it("uses Seoul and respects an intraday cutoff rather than granting the whole day", () => {
    const result = optimizeJobs([job("fits", 1, 2, "2026-11-01", "01:00"), job("too-long", 2, 9, "2026-11-01", "01:00")],
      { now: new Date("2026-10-31T14:00:00Z"), todayRemainingHours: 0.5, dailyAvailableHours: 8 });
    expect(result.recommendedIds).toEqual(["fits"]);
    expect(result.checkpoints[0].capacityHours).toBe(1.5);
    expect(result.excluded).toEqual([{ id: "too-long", reason: "insufficient-time" }]);
  });

  it("caps today's budget by actual wall-clock time remaining", () => {
    const result = optimizeJobs([job("a", 1, 1, "2026-11-01", null)], {
      now: new Date("2026-10-31T23:30:00+09:00"), todayRemainingHours: 8, dailyAvailableHours: 8,
    });
    expect(result.totalScore).toBe(0);
    expect(result.checkpoints[0].capacityHours).toBe(0.5);
  });

  it("never invents an end-of-day time when the deadline time is absent", () => {
    const result = optimizeJobs([job("date-only", 3, 8, "2026-11-01", null), job("timed", 3, 7)], options);
    expect(result.recommendedIds).toEqual(["timed"]);
    expect(result.excluded).toEqual([{ id: "date-only", reason: "insufficient-time" }]);
    expect(result.checkpoints[0].deadlineTime).toBeNull();
    expect(result.checkpoints[0].capacityHours).toBe(2);
  });

  it("includes leap days and year transitions without local timezone arithmetic", () => {
    const leap = optimizeJobs([job("leap", 3, 10, "2028-03-01", null)], {
      now: new Date("2028-02-28T23:00:00+09:00"), todayRemainingHours: 1, dailyAvailableHours: 2,
    });
    expect(leap.totalHours).toBe(3);
    const year = optimizeJobs([job("year", 4, 1, "2027-01-02", null)], {
      now: new Date("2026-12-31T23:00:00+09:00"), todayRemainingHours: 1, dailyAvailableHours: 3,
    });
    expect(year.checkpoints[0].capacityHours).toBe(4);
  });

  it("treats a passed or exact-now deadline as closed and rounds seconds conservatively", () => {
    const result = optimizeJobs([
      job("passed", 1, 50, "2026-10-31", "15:29"), job("now", 1, 50, "2026-10-31", "15:30"),
      job("minute", 1 / 60, 2, "2026-10-31", "15:31"),
    ], { ...options, now: new Date("2026-10-31T15:30:30+09:00") });
    expect(result.recommendedIds).toEqual([]);
    expect(result.excluded.map(item => item.reason)).toEqual(["deadline-passed", "deadline-passed", "insufficient-time"]);
  });

  it("allows exact capacity, uses remaining hours independently of the daily setting, and handles zero availability", () => {
    expect(optimizeJobs([job("a", 2, 1, "2026-10-31", "18:00")], { ...options, dailyAvailableHours: 0 }).totalHours).toBe(2);
    expect(optimizeJobs([job("a", 1, 1)], { ...options, dailyAvailableHours: 0, todayRemainingHours: 0 }).totalScore).toBe(0);
  });

  it("breaks score ties by less preparation, then stable lexicographic IDs", () => {
    const candidates = [job("b", 6, 10), job("a", 6, 10), job("c", 5, 10), job("zero", 1, 0)];
    expect(optimizeJobs(candidates, options).recommendedIds).toEqual(["c"]);
    expect(optimizeJobs(candidates.slice(0, 2), options).recommendedIds).toEqual(["a"]);
    expect(optimizeJobs(candidates.slice(0, 2).reverse(), options).recommendedIds).toEqual(["a"]);
    expect(optimizeJobs([job("zero", 1, 0)], options).recommendedIds).toEqual([]);
    expect(optimizeJobs([], options)).toMatchObject({ recommendedIds: [], totalScore: 0, totalHours: 0, checkpoints: [] });
  });

  it("returns no partial answer if the exact search limit is reached", () => {
    expect(() => optimizeJobs([job("a", 4, 7), job("b", 3, 5), job("c", 3, 5)], { ...options, maxNodes: 1 }))
      .toThrowError(OptimizationError);
    try { optimizeJobs([job("a", 1, 1)], { ...options, maxNodes: 1 }); }
    catch (error) { expect((error as OptimizationError).code).toBe("SEARCH_LIMIT"); }
  });

  it.each([
    { estimatedHours: 0 }, { estimatedHours: 1e-12 }, { estimatedHours: -1 }, { estimatedHours: Infinity }, { estimatedHours: 1.001 },
    { priorityScore: -1 }, { priorityScore: 1.5 }, { priorityScore: NaN }, { deadlineDate: "2026-02-30" },
    { deadlineTime: "24:00" }, { id: "" },
  ])("rejects invalid candidate input %j", patch => {
    expect(() => optimizeJobs([{ ...job("a", 1, 1), ...patch }], options)).toThrowError(OptimizationError);
  });

  it("rejects duplicate IDs, invalid availability/time, and unsafe score totals", () => {
    expect(() => optimizeJobs([job("a", 1, 1), job("a", 2, 2)], options)).toThrowError(OptimizationError);
    expect(() => optimizeJobs([], { ...options, dailyAvailableHours: 25 })).toThrowError(OptimizationError);
    expect(() => optimizeJobs([], { ...options, todayRemainingHours: -1 })).toThrowError(OptimizationError);
    expect(() => optimizeJobs([], { ...options, now: new Date("invalid") })).toThrowError(OptimizationError);
    expect(() => optimizeJobs([job("a", 1, Number.MAX_SAFE_INTEGER), job("b", 1, 1)], options)).toThrowError(OptimizationError);
  });

  it("matches an independent exhaustive-subset oracle across varied deadlines and input orders", () => {
    // Capacities are hand-derived from 2h remaining today + 4h per later day.
    const slots = [
      { date: "2026-10-31", time: "18:00", capacity: 120 },
      { date: "2026-11-01", time: "01:00", capacity: 180 },
      { date: "2026-11-01", time: "12:00", capacity: 360 },
      { date: "2026-11-02", time: "00:00", capacity: 360 },
      { date: "2026-11-02", time: "12:00", capacity: 600 },
    ];
    let seed = 192837;
    const random = (max: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
    for (let trial = 0; trial < 100; trial++) {
      const data = Array.from({ length: 9 }, (_, i) => {
        const slot = slots[random(slots.length)];
        return { ...job(`job-${i}`, (random(12) + 1) / 4, random(21), slot.date, slot.time), capacity: slot.capacity };
      });
      let expectedScore = 0;
      let expectedWork = 0;
      let expectedIds: string[] = [];
      for (let mask = 0; mask < 2 ** data.length; mask++) {
        const chosen = data.filter((_, i) => mask & (1 << i));
        const feasible = slots.every(slot => chosen.filter(item => item.capacity <= slot.capacity)
          .reduce((sum, item) => sum + Math.round(item.estimatedHours * 60), 0) <= slot.capacity);
        if (!feasible) continue;
        const score = chosen.reduce((sum, item) => sum + item.priorityScore, 0);
        const work = chosen.reduce((sum, item) => sum + Math.round(item.estimatedHours * 60), 0);
        const ids = chosen.map(item => item.id).sort();
        if (score > expectedScore || (score === expectedScore && (work < expectedWork
          || (work === expectedWork && ids.join("\u0000") < expectedIds.join("\u0000"))))) {
          expectedScore = score; expectedWork = work; expectedIds = ids;
        }
      }
      for (const order of [data, [...data].reverse()]) {
        const result = optimizeJobs(order, options);
        expect(result.totalScore, `trial ${trial}`).toBe(expectedScore);
        expect(result.totalHours, `trial ${trial}`).toBe(expectedWork / 60);
        expect(result.recommendedIds, `trial ${trial}`).toEqual(expectedIds);
        expect(result.checkpoints.every(point => point.requiredHours <= point.capacityHours)).toBe(true);
      }
    }
  });
});