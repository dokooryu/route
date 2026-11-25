import { expect, it } from "vitest";
import { fetchJobPage } from "@/lib/security/safe-fetch";
import { analyzeJobUrl } from "@/lib/extraction/analyze";
it.skipIf(!process.env.LIVE_JOB_URL)("fetches and analyzes a user-supplied live job URL without fixtures", async () => {
  if (process.env.LIVE_EXPECT_ERROR) {
    await expect(fetchJobPage(process.env.LIVE_JOB_URL!)).rejects.toMatchObject({ code: process.env.LIVE_EXPECT_ERROR });
    return;
  }
  const result = await analyzeJobUrl(process.env.LIVE_JOB_URL!);
  console.info("LIVE_ANALYSIS", JSON.stringify(result, null, 2));

  expect(result.draft.sourceUrl).toMatch(/^https?:/);
  expect(result.draft.company).not.toBe("");
  if (process.env.LIVE_EXPECT_COMPANY) expect(result.draft.company).toBe(process.env.LIVE_EXPECT_COMPANY);
  if (process.env.LIVE_EXPECT_POSITION) expect(result.draft.position).toContain(process.env.LIVE_EXPECT_POSITION);
  if (process.env.LIVE_EXPECT_METHOD) expect(result.method).toBe(process.env.LIVE_EXPECT_METHOD);
  expect(result.draft.position).not.toBe("");
  if (process.env.LIVE_EXPECT_DATE) expect(result.draft.deadlineDate).toBe(process.env.LIVE_EXPECT_DATE);
  if (process.env.LIVE_EXPECT_TIME) expect(result.draft.deadlineTime).toBe(process.env.LIVE_EXPECT_TIME);
}, 90000);
