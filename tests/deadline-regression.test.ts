import { describe, expect, it } from "vitest";
import { parseHtmlDeadline } from "@/lib/extraction/deadline";
describe("explicit abbreviated reception ranges", () => {
  it.each(["채용공고 게시 및 서류접수 : ’26. 10. 27.(화) ∼ 11. 16.(월) 10시", "서류접수 : ’26. 10. 27.(화) ~ 11. 16.(월) 10:00"])("reads the real IBK format: %s", text => {
    expect(parseHtmlDeadline(text, { contextYear: 2027, timeZone: "Asia/Seoul" })).toMatchObject({ date: "2026-11-16", time: "10:00", status: "scheduled" });
  });
  it("does not infer the current century without document context", () => expect(parseHtmlDeadline("서류접수 : ’26. 10. 27. ~ 11. 16. 10시").status).toBe("unknown"));
  it("does not copy the program year into the application year", () => expect(parseHtmlDeadline("서류접수 : ’26. 10. 27. ~ 11.16", { contextYear: 2027 }).date).toBe("2026-11-16"));
  it("does not infer a year for a standalone month and day", () => expect(parseHtmlDeadline("마감일 11.16", { contextYear: 2027 }).status).toBe("unknown"));
  it("inherits the explicit start year within a complete range", () => expect(parseHtmlDeadline("접수기간 2026.10.27 ~ 11.16").date).toBe("2026-11-16"));
  it("reads a multiline range end instead of its start", () => expect(parseHtmlDeadline("접수기간 2026.10.27 ~\n2026.11.16").date).toBe("2026-11-16"));
  it("does not use a start date when the end is missing", () => expect(parseHtmlDeadline("접수기간 2026.10.27 ~").status).toBe("unknown"));
  it("does not grab an interview date after an incomplete range", () => expect(parseHtmlDeadline("접수기간 2026.10.27 ~\n면접일 2026.11.16").status).toBe("unknown"));
  it("does not guess a year rollover", () => expect(parseHtmlDeadline("접수기간 2026.12.27 ~ 01.16").status).toBe("unknown"));
  it("supports an explicitly written year rollover", () => expect(parseHtmlDeadline("접수기간 2026.12.27 ~ 2027.01.16").date).toBe("2027-01-16"));
  it("supports compact dash-separated full dates", () => expect(parseHtmlDeadline("모집기간 2026.10.27-2026.11.16").date).toBe("2026-11-16"));
  it.each(["영입기간", "모집기간", "접수 기한"])("accepts an explicit %s label", label => expect(parseHtmlDeadline(`${label} 2026.11.16`).date).toBe("2026-11-16"));
  it("does not invent a time when only a date is present", () => expect(parseHtmlDeadline("마감일 2026.11.16", { timeZone: "Asia/Seoul" }).time).toBeNull());
  it("uses an explicit whole hour without inventing an end-of-day time", () => expect(parseHtmlDeadline("마감일 2026.11.16 10시 KST").time).toBe("10:00"));
  it("keeps unzoned whole hours null on arbitrary websites", () => expect(parseHtmlDeadline("마감일 2026.11.16 10시").time).toBeNull());
  it("supports time in parentheses", () => expect(parseHtmlDeadline("마감일 2026.11.16 (10:00) KST").time).toBe("10:00"));
  it("does not replace OCR letters with numeric characters", () => expect(parseHtmlDeadline("마감일 2O26.11.16").status).toBe("unknown"));
  it("merges agreeing date-only and timed candidates", () => expect(parseHtmlDeadline("마감일 2026.11.16\n지원 마감 2026.11.16 10시 KST").time).toBe("10:00"));
});
