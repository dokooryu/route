import { expect, test } from "@playwright/test";
const source = "https://ibk1.incruit.com/hire/viewhire.asp?projectid=114";
async function verify(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "공고 등록", exact: true }).first().click();
  await page.getByLabel("채용 공고 URL").fill(source);
  const responsePromise = page.waitForResponse(response => response.url().endsWith("/api/analyze") && response.request().method() === "POST", { timeout: 80000 });
  await page.getByRole("button", { name: "공고 분석하기" }).click();
  const payload = await (await responsePromise).json();
  expect(payload.draft?.company, JSON.stringify(payload)).toBe("IBK기업은행");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("textbox", { name: /기업명/ })).toHaveValue("IBK기업은행", { timeout: 75000 });
  await expect(dialog.getByRole("textbox", { name: /직무/ })).toHaveValue("체험형 청년인턴");
  await expect(dialog.getByLabel("마감일", { exact: true })).toHaveValue("2026-11-16");
  await expect(dialog.getByLabel(/마감 시간/)).toHaveValue("10:00");
  await dialog.getByText("이미지에서 읽은 내용 확인", { exact: true }).click();
  await expect(dialog.getByRole("link", { name: /원본 공고 이미지 열기/ })).toBeVisible();
  await expect(dialog.locator(".ocr-evidence pre")).toContainText("체험형 청년인턴");
  expect(await page.evaluate(() => localStorage.getItem("deadline-note:jobs:v1"))).toBeNull();
  await page.getByRole("button", { name: "확인 후 등록" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const cell = page.locator(".calendar-cell").filter({ has: page.getByRole("button", { name: "2026-11-16 일정 보기", exact: true }) });
  await expect(cell.locator(".calendar-event")).toContainText("IBK기업은행");
  await expect(cell.locator(".calendar-event")).toContainText("10:00");
}
test("OCR evidence can be reviewed before registration", async ({ page }) => {
  test.setTimeout(90000);
  await page.route("**/api/analyze", route => route.fulfill({ json: {
    draft: { company: "IBK기업은행", position: "체험형 청년인턴", deadlineDate: "2026-11-16", deadlineTime: "10:00", deadlineStatus: "scheduled", sourceUrl: source },
    method: "ocr", sources: { company: "ocr", position: "ocr", deadline: "ocr" }, warnings: ["이미지 인식 결과를 확인해 주세요."],
    evidence: [{ imageUrl: "https://c.incru.it/newjobpost/2026/10_ibk/ibk_261021.png", text: "2027년 동계\n체험형 청년인턴 채용공고", confidence: 93 }],
  } }));
  await verify(page);
});
test("live IBK image posting reaches the calendar through local OCR", async ({ page }) => {
  test.skip(!process.env.LIVE_IBK_OCR_E2E, "Set LIVE_IBK_OCR_E2E=1 to call the actual public posting and local OCR engine.");
  test.setTimeout(90000);
  await verify(page);
});
