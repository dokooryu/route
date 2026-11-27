import { describe, expect, it } from "vitest";
import { PythonOptimizerError, runPythonOptimizer } from "@/lib/optimization/python-runner";
import type { OptimizeCandidate, OptimizeOptions, OptimizationResult } from "@/lib/optimization/types";
import { optimizeJobs as legacyOptimizeJobs } from "./reference/legacy-typescript-optimizer";
const options: OptimizeOptions = { now: "2026-10-31T15:30:00+09:00", dailyAvailableHours: 4, todayRemainingHours: 2 };
function job(id: string, hours: number, score: number, date = "2026-11-01", time: string | null = "12:00"): OptimizeCandidate {
  return { id, company: `기업 ${id}`, position: "개발자", deadlineDate: date, deadlineTime: time, estimatedHours: hours, priorityScore: score };
}
function semantic(result: OptimizationResult) { const { stats: _stats, ...value } = result; return value; }
const cases: Array<{ name: string; candidates: OptimizeCandidate[]; options?: Partial<OptimizeOptions> }> = [
  { name: "score and density greedy counterexample", candidates: [job("a", 4, 7), job("b", 3, 5), job("c", 3, 5)] },
  { name: "all deadline prefixes", candidates: [job("early-a", 2, 8, "2026-10-31", "19:00"), job("early-b", 2, 9, "2026-10-31", "19:00"), job("late", 2, 7)], options: { todayRemainingHours: 3, dailyAvailableHours: 3 } },
  { name: "Seoul intraday cutoff", candidates: [job("fits", 1, 2, "2026-11-01", "01:00"), job("long", 2, 9, "2026-11-01", "01:00")], options: { now: "2026-10-31T14:00:00Z", todayRemainingHours: 0.5, dailyAvailableHours: 8 } },
  { name: "date-only cutoff keeps null", candidates: [job("date-only", 3, 8, "2026-11-01", null), job("timed", 3, 7)] },
  { name: "actual remaining wall-clock minutes", candidates: [job("a", 1, 1, "2026-11-01", null)], options: { now: "2026-10-31T23:30:00+09:00", todayRemainingHours: 8, dailyAvailableHours: 8 } },
  { name: "leap day", candidates: [job("leap", 3, 10, "2028-03-01", null)], options: { now: "2028-02-28T23:00:00+09:00", todayRemainingHours: 1, dailyAvailableHours: 2 } },
  { name: "year transition", candidates: [job("year", 4, 1, "2027-01-02", null)], options: { now: "2026-12-31T23:00:00+09:00", todayRemainingHours: 1, dailyAvailableHours: 3 } },
  { name: "passed deadline and conservative partial minute", candidates: [job("passed", 1, 50, "2026-10-31", "15:29"), job("now", 1, 50, "2026-10-31", "15:30"), job("minute", 1 / 60, 2, "2026-10-31", "15:31")], options: { now: "2026-10-31T15:30:30+09:00" } },
  { name: "score tie by work then ID", candidates: [job("b", 6, 10), job("a", 6, 10), job("c", 5, 10), job("zero", 1, 0)] },
  { name: "empty input", candidates: [] },
];
describe("real Python optimizer integration", () => {
  it.each(cases)("preserves the previous exact result: $name", async value => {
    const settings = { ...options, ...value.options };
    const expected = legacyOptimizeJobs(value.candidates, { ...settings, now: new Date(settings.now) });
    const actual = await runPythonOptimizer({ candidates: value.candidates, options: settings });
    expect(semantic(actual)).toEqual(semantic(expected));
    expect(actual.checkpoints.every(point => point.requiredHours <= point.capacityHours)).toBe(true);
  });
  it("returns an explicit search error instead of a partial optimum", async () => {
    await expect(runPythonOptimizer({ candidates: [job("a", 4, 7), job("b", 3, 5), job("c", 3, 5)], options: { ...options, maxNodes: 1 } }))
      .rejects.toMatchObject({ code: "SEARCH_LIMIT", status: 422 });
  });
  it("rejects sub-minute positive work inside Python itself", async () => {
    await expect(runPythonOptimizer({ candidates: [job("a", 1e-12, 5)], options })).rejects.toBeInstanceOf(PythonOptimizerError);
    await expect(runPythonOptimizer({ candidates: [job("a", 1e-12, 5)], options })).rejects.toMatchObject({ code: "INVALID_INPUT", status: 400 });
  });
  it("matches independent exhaustive subsets and the historical TypeScript solver in 100 generated cases, both input orders", async () => {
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
      let expectedScore = 0, expectedWork = 0;
      let expectedIds: string[] = [];
      for (let mask = 0; mask < 2 ** data.length; mask++) {
        const selected = data.filter((_, i) => mask & (1 << i));
        if (!slots.every(slot => selected.filter(item => item.capacity <= slot.capacity).reduce((sum, item) => sum + Math.round(item.estimatedHours * 60), 0) <= slot.capacity)) continue;
        const score = selected.reduce((sum, item) => sum + item.priorityScore, 0);
        const work = selected.reduce((sum, item) => sum + Math.round(item.estimatedHours * 60), 0);
        const ids = selected.map(item => item.id).sort();
        if (score > expectedScore || (score === expectedScore && (work < expectedWork || (work === expectedWork && ids.join("\u0000") < expectedIds.join("\u0000"))))) {
          expectedScore = score; expectedWork = work; expectedIds = ids;
        }
      }
      for (const order of [data, [...data].reverse()]) {
        const candidates = order.map(({ capacity: _capacity, ...candidate }) => candidate);
        const actual = await runPythonOptimizer({ candidates, options });
        expect(actual.totalScore, `trial ${trial}`).toBe(expectedScore);
        expect(actual.totalHours, `trial ${trial}`).toBe(expectedWork / 60);
        expect(actual.recommendedIds, `trial ${trial}`).toEqual(expectedIds);
        const previous = legacyOptimizeJobs(candidates, { ...options, now: new Date(options.now) });
        expect(semantic(actual), `migration trial ${trial}`).toEqual(semantic(previous));
      }
    }
  }, 60_000);
});