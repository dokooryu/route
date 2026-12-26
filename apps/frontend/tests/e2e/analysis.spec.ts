import { expect, test } from "@playwright/test";
// Mock only the transport result to test review/edit/confirmation independently of external sites.
for (const status of ["scheduled", "rolling", "unknown"] as const) {
  test(`analysis review and registration: ${status}`, async ({ page }) => {
    await page.route("**/api/analyze", route => route.fulfill({ json: {
      draft: { company: "분석 기업", position: "서버 개발자", sourceUrl: `https://example.com/${status}`, deadlineStatus: status,
        deadlineDate: status === "scheduled" ? "2026-11-30" : null, deadlineTime: null },
      method: "json-ld", sources: { company: "json-ld", position: "json-ld", deadline: status === "scheduled" ? "json-ld" : null }, warnings: [],
    } }));
    await page.goto("/"); await page.getByRole("button", { name: "공고 등록", exact: true }).first().click();
    await page.getByLabel("채용 공고 URL").fill(`https://example.com/${status}`);
    await page.getByRole("button", { name: "공고 분석하기" }).click();
    await expect(page.getByRole("dialog").getByRole("textbox", { name: /기업명/ })).toHaveValue("분석 기업");
    expect(await page.evaluate(() => localStorage.getItem("deadline-note:jobs:v1"))).toBeNull();
    await page.getByRole("dialog").getByRole("textbox", { name: /직무/ }).fill("사용자가 수정한 직무");
    await page.getByRole("button", { name: "확인 후 등록" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(status === "scheduled" ? ".calendar-event" : ".list-card .job-row")).toContainText("분석 기업");
    const data = await page.evaluate(() => JSON.parse(localStorage.getItem("deadline-note:jobs:v1")!).jobs[0]);
    expect(data.position).toBe("사용자가 수정한 직무"); expect(data.deadlineTime).toBeNull(); expect(data.deadlineStatus).toBe(status);
  });
}
