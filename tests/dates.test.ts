import { describe, expect, it } from "vitest";
import { calendarDays, daysUntil, isDate, isTime, seoulToday } from "@/lib/dates";
describe("calendar dates", () => {
  it("uses Seoul today even when UTC is still the previous day", () => expect(seoulToday(new Date("2026-10-29T16:00:00Z"))).toBe("2026-10-30"));
  it("validates leap days", () => { expect(isDate("2028-02-29")).toBe(true); expect(isDate("2026-02-29")).toBe(false); });
  it("creates a Sunday-first 42-day grid across year boundaries", () => { const days = calendarDays(2027, 0); expect(days).toHaveLength(42); expect(days[0]).toBe("2026-12-27"); expect(days[41]).toBe("2027-02-06"); });
  it("calculates D-day without local timezone shifts", () => expect(daysUntil("2026-11-01", "2026-10-30")).toBe(2));
  it("does not accept invalid times", () => { expect(isTime("24:00")).toBe(false); expect(isTime("23:59")).toBe(true); });
});
