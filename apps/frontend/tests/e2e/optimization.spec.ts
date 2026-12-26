import { expect, test, type Page } from "@playwright/test";
import type { Job } from "../../src/lib/model";

const NOW = "2026-10-31T00:00:00.000Z"; // 09:00 Asia/Seoul
function job(id: string, company: string, date = "2026-10-31", hours: number | null = 3, score: number | null = 6): Job {
  return { id, company, position: "개발자", deadlineDate: date, deadlineTime: "23:59", deadlineStatus: "scheduled",
    sourceUrl: `https://example.com/jobs/${id}`, createdAt: NOW, updatedAt: NOW,
    estimatedHours: hours, priorityScore: score };
}
async function seed(page: Page, jobs: Job[]) {
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript(value => {
    if (!localStorage.getItem("optimization-e2e-seeded")) {
      localStorage.setItem("deadline-note:jobs:v1", JSON.stringify({ version: 1, jobs: value }));
      localStorage.setItem("optimization-e2e-seeded", "1");
    }
  }, jobs);
  await page.goto("/");
  await expect(page.locator(".calendar-cell")).toHaveCount(42);
}
const choice = (page: Page, company: string) => page.getByRole("checkbox", { name: `${company} 개발자 비교 선택`, exact: true });
function observeCalculations(page: Page) {
  let count = 0;
  page.on("request", request => { if (request.url().endsWith("/api/optimize") && request.method() === "POST") count++; });
  return () => count;
}
const optimizationResponse = (page: Page) => page.waitForResponse(response => response.url().endsWith("/api/optimize") && response.request().method() === "POST");

test("calendar and list share selections; explicit comparison persists missing inputs and marks changed results stale", async ({ page }) => {
  const calculationCount = observeCalculations(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await seed(page, [job("a", "단독기업", undefined, 6, 11), job("b", "조합기업B"), job("c", "조합기업C", undefined, null, null), job("ignored", "비교하지않은기업", "2026-11-03", 1, 1000)]);
  // A score-sorted choice takes A (11); exact optimization must take B+C (12).
  await page.locator(".calendar-card").getByRole("checkbox", { name: "단독기업 개발자 비교 선택", exact: true }).check();
  await page.locator(".calendar-card").getByRole("checkbox", { name: "조합기업B 개발자 비교 선택", exact: true }).check();
  await page.getByRole("button", { name: /모든 공고/ }).click();
  await expect(choice(page, "단독기업")).toBeChecked();
  await expect(choice(page, "조합기업B")).toBeChecked();
  await choice(page, "조합기업C").check();
  await page.getByRole("button", { name: "선택한 공고 비교하기", exact: true }).click();
  await expect(page.getByRole("tab", { name: "직접 선택", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  const run = page.getByRole("button", { name: "비교하기", exact: true });
  await expect(page.getByLabel("조합기업C 준비 시간", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("조합기업C 우선순위 점수", { exact: true })).toHaveValue("");
  if (await run.isEnabled()) {
    await run.click();
    await expect(page.locator(".comparison-workspace").getByRole("alert")).toContainText(/준비 시간|점수/);
  } else await expect(run).toBeDisabled();
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  expect(calculationCount()).toBe(0); // Missing inputs never reach the calculation API.
  await page.getByLabel("조합기업C 준비 시간", { exact: true }).fill("3");
  await page.getByLabel("조합기업C 우선순위 점수", { exact: true }).fill("6");
  await page.getByLabel("하루 가용 시간", { exact: true }).fill("6");
  await page.getByLabel("오늘 남은 시간", { exact: true }).fill("6");
  expect(calculationCount()).toBe(0);
  const firstCalculation = optimizationResponse(page);
  await run.click();
  const firstResponse = await firstCalculation;
  expect(firstResponse.status()).toBe(200);
  expect((await firstResponse.json()).result).toMatchObject({ totalScore: 12, totalHours: 6 });
  const sent = firstResponse.request().postDataJSON();
  expect(sent.candidates.map((candidate: { id: string }) => candidate.id).sort()).toEqual(["a", "b", "c"]);
  expect(sent.options.now).toBe(NOW);
  expect(calculationCount()).toBe(1);
  const result = page.getByRole("region", { name: "비교 결과", exact: true });
  await expect(result).toBeVisible();
  await expect(result).toContainText("비교 대상 내 최적해");
  await expect(result).toContainText(/12\s*점/);
  await expect(result).toContainText(/6\s*(시간|h)/);
  const recommended = result.getByRole("region", { name: "추천 지원 조합", exact: true });
  await expect(recommended).toContainText("조합기업B");
  await expect(recommended).toContainText("조합기업C");
  await expect(recommended).not.toContainText("단독기업");
  await expect(result.getByRole("region", { name: "제외된 공고", exact: true })).toContainText("단독기업");
  await page.getByLabel("조합기업B 우선순위 점수", { exact: true }).fill("9");
  await expect(page.getByRole("status").filter({ hasText: "이전 계산 결과입니다." })).toBeVisible();
  await expect(result).toContainText(/12\s*점/); // Editing never starts another calculation.
  expect(calculationCount()).toBe(1);
  const secondCalculation = optimizationResponse(page);
  await run.click();
  expect((await secondCalculation).status()).toBe(200);
  expect(calculationCount()).toBe(2);
  await expect(result).toContainText(/15\s*점/);
  await expect(page.getByRole("status").filter({ hasText: "이전 계산 결과입니다." })).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: /모든 공고/ }).click();
  // Selection may be session-only; preparation inputs remain persisted job data.
  await choice(page, "조합기업B").check();
  await choice(page, "조합기업C").check();
  await page.getByRole("button", { name: "선택한 공고 비교하기", exact: true }).click();
  await expect(page.getByLabel("조합기업B 우선순위 점수", { exact: true })).toHaveValue("9");
  await expect(page.getByLabel("조합기업C 준비 시간", { exact: true })).toHaveValue("3");
  expect(errors).toEqual([]);
});

test("automatic deadline filters and nearby groups only suggest comparison candidates", async ({ page }) => {
  const calculationCount = observeCalculations(page);
  await seed(page, [job("a", "같은마감A", "2026-11-01"), job("b", "같은마감B", "2026-11-01"),
    job("c", "다음날기업", "2026-11-02"), job("d", "D4기업", "2026-11-04"), job("d2", "D4동료기업", "2026-11-04"), job("e", "D10기업", "2026-11-10"), job("e2", "D10동료기업", "2026-11-10"),
    { ...job("rolling", "상시기업"), deadlineStatus: "rolling", deadlineDate: null, deadlineTime: null }]);
  await page.getByRole("button", { name: "지원 조합 비교", exact: true }).click();
  await page.getByRole("tab", { name: "자동 비교", exact: true }).click();
  await page.getByLabel("마감 범위", { exact: true }).selectOption("3");
  await page.getByLabel("그룹 간격", { exact: true }).selectOption("1");
  const panel = page.getByRole("tabpanel", { name: "자동 비교", exact: true });
  const filteredChoice = (company: string) => panel.getByRole("checkbox", { name: `${company} 개발자 비교 선택`, exact: true });
  await expect(panel.getByRole("checkbox")).toHaveCount(3);
  await expect(filteredChoice("같은마감A")).toHaveCount(1);
  await expect(filteredChoice("D4기업")).toHaveCount(0);
  await expect(filteredChoice("D10기업")).toHaveCount(0);
  await expect(filteredChoice("상시기업")).toHaveCount(0);
  // Nearby groups are independent of the D-day filter and cover all scheduled jobs.
  const groups = panel.getByTestId("comparison-group");
  await expect(groups).toHaveCount(3);
  await expect(groups.filter({ hasText: "같은마감A" })).toContainText("같은마감B");
  await expect(groups.filter({ hasText: "같은마감A" })).toContainText("다음날기업");
  await expect(groups.filter({ hasText: "같은마감A" })).not.toContainText("D4기업");
  await expect(groups.filter({ hasText: "D4기업" })).toContainText("D4동료기업");
  await expect(groups.filter({ hasText: "D10기업" })).toContainText("D10동료기업");
  await expect(groups.filter({ hasText: "상시기업" })).toHaveCount(0);
  await groups.filter({ hasText: "같은마감A" }).getByRole("button", { name: "이 그룹 선택", exact: true }).click();
  await expect(filteredChoice("같은마감A")).toBeChecked();
  await expect(filteredChoice("같은마감B")).toBeChecked();
  await expect(filteredChoice("다음날기업")).toBeChecked();
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  await page.getByLabel("마감 범위", { exact: true }).selectOption("7");
  await expect(panel.getByRole("checkbox")).toHaveCount(5);
  await expect(filteredChoice("D4기업")).toHaveCount(1);
  await expect(filteredChoice("D10기업")).toHaveCount(0);
  await expect(groups).toHaveCount(3);
  await page.getByLabel("마감 범위", { exact: true }).selectOption("14");
  await expect(panel.getByRole("checkbox")).toHaveCount(7);
  await expect(filteredChoice("D10기업")).toHaveCount(1);
  await expect(groups).toHaveCount(3);
  await page.getByLabel("그룹 간격", { exact: true }).selectOption("3");
  await expect(groups.filter({ hasText: "같은마감A" })).toContainText("D4기업");
  await expect(groups.filter({ hasText: "같은마감A" })).not.toContainText("D10기업");
  await page.getByLabel("그룹 간격", { exact: true }).selectOption("7");
  await expect(groups.filter({ hasText: "같은마감A" })).toContainText("D4기업");
  await expect(groups.filter({ hasText: "같은마감A" })).not.toContainText("D10기업");
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  expect(calculationCount()).toBe(0);
});

test("comparison input and results fit a mobile viewport", async ({ page }) => {
  const calculationCount = observeCalculations(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(page, [job("a", "긴이름의테스트기업A"), job("b", "긴이름의테스트기업B")]);
  await page.getByRole("button", { name: "메뉴 열기", exact: true }).click();
  await page.getByRole("button", { name: /모든 공고/ }).click();
  await choice(page, "긴이름의테스트기업A").check();
  await choice(page, "긴이름의테스트기업B").check();
  await page.getByRole("button", { name: "선택한 공고 비교하기", exact: true }).click();
  await page.getByLabel("하루 가용 시간", { exact: true }).fill("6");
  await page.getByLabel("오늘 남은 시간", { exact: true }).fill("6");
  expect(calculationCount()).toBe(0);
  const completed = optimizationResponse(page);
  await page.getByRole("button", { name: "비교하기", exact: true }).click();
  const response = await completed;
  expect(response.status()).toBe(200);
  expect((await response.json()).result.totalScore).toBe(12);
  expect(calculationCount()).toBe(1);
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/optimization-mobile.png", fullPage: true });
});
test("Python API failure preserves comparison inputs and allows a successful retry", async ({ page }) => {
  const calculationCount = observeCalculations(page);
  const unavailable = "Python 실행 환경을 찾을 수 없습니다. Python 설치 경로를 확인해 주세요.";
  await page.route("**/api/optimize", route => route.fulfill({ status: 503, json: { error: { code: "PYTHON_UNAVAILABLE", message: unavailable } } }));
  await seed(page, [job("a", "재시도기업A"), job("b", "재시도기업B")]);
  await page.getByRole("button", { name: /모든 공고/ }).click();
  await choice(page, "재시도기업A").check();
  await choice(page, "재시도기업B").check();
  await page.getByRole("button", { name: "선택한 공고 비교하기", exact: true }).click();
  await page.getByLabel("하루 가용 시간", { exact: true }).fill("6");
  await page.getByLabel("오늘 남은 시간", { exact: true }).fill("6");
  const run = page.getByRole("button", { name: "비교하기", exact: true });
  await run.click();
  await expect(page.locator(".comparison-workspace").getByRole("alert")).toContainText(unavailable);
  await expect(run).toBeEnabled();
  await expect(page.getByLabel("재시도기업A 준비 시간", { exact: true })).toHaveValue("3");
  await expect(page.getByLabel("재시도기업B 우선순위 점수", { exact: true })).toHaveValue("6");
  await expect(page.getByLabel("하루 가용 시간", { exact: true })).toHaveValue("6");
  await expect(page.getByLabel("오늘 남은 시간", { exact: true })).toHaveValue("6");
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  expect(calculationCount()).toBe(1);
  await page.unroute("**/api/optimize");
  const retry = optimizationResponse(page);
  await run.click();
  const response = await retry;
  expect(response.status()).toBe(200);
  expect((await response.json()).result.totalScore).toBe(12);
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toContainText(/12\s*점/);
  expect(calculationCount()).toBe(2);
});