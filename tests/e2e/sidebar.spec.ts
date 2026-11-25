import { expect, test, type Page } from "@playwright/test";

const sidebar = (page: Page) => page.locator(".sidebar");
const mainPosition = async (page: Page) => (await page.locator(".main-shell").boundingBox())!.x;
async function expectFocusInsideSidebar(page: Page) {
  await expect.poll(() => sidebar(page).evaluate(panel => panel.contains(document.activeElement))).toBe(true);
}

test("desktop sidebar previews on hover without moving content and can stay pinned open", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page.mouse.move(600, 160);
  const panel = sidebar(page);
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(panel).toHaveAttribute("data-pinned", "false");
  await expect(panel).toHaveCSS("width", "72px");
  const collapsedPosition = await mainPosition(page);
  await page.screenshot({ path: "test-results/sidebar-collapsed.png", fullPage: false });

  await panel.hover();
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await expect(panel).toHaveCSS("width", "216px");
  expect(await mainPosition(page)).toBeCloseTo(collapsedPosition, 1);
  await expect(panel.getByRole("button", { name: "모든 공고", exact: true })).toBeVisible();
  await page.screenshot({ path: "test-results/sidebar-hover.png", fullPage: false });
  await page.mouse.move(600, 160);
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(panel).toHaveCSS("width", "72px");

  await panel.getByRole("button", { name: "메뉴 고정", exact: true }).click();
  const unpin = panel.getByRole("button", { name: "메뉴 고정 해제", exact: true });
  await expect(unpin).toHaveAttribute("aria-pressed", "true");
  await expect(panel).toHaveAttribute("data-pinned", "true");
  await page.mouse.move(600, 160);
  await page.getByRole("textbox", { name: "기업명 또는 직무 검색" }).focus();
  await expect(panel).toHaveCSS("width", "216px");
  await expect.poll(() => mainPosition(page)).toBeGreaterThan(collapsedPosition + 100);
  await page.screenshot({ path: "test-results/sidebar-pinned.png", fullPage: false });

  await unpin.click();
  await page.mouse.move(600, 160);
  await page.getByRole("textbox", { name: "기업명 또는 직무 검색" }).focus();
  await expect(panel).toHaveAttribute("data-pinned", "false");
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect.poll(() => mainPosition(page)).toBeCloseTo(collapsedPosition, 1);
});

test("keyboard focus reveals desktop navigation and Escape collapses it without losing access", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto("/");
  await page.mouse.move(600, 160);
  const panel = sidebar(page);
  const pin = panel.getByRole("button", { name: "메뉴 고정", exact: true });
  await pin.focus();
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(panel).toHaveAttribute("data-pinned", "false");
  await expect(pin).toBeFocused();

  const allJobs = panel.getByRole("button", { name: "모든 공고", exact: true });
  await allJobs.focus();
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("모든 공고");
  await expect(allJobs).toHaveAttribute("aria-current", "page");
});

test("mobile menu traps focus, leaves calendar space available, and closes after navigation", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const panel = sidebar(page);
  const opener = page.locator(".topbar button").first();
  await expect(opener).toHaveAccessibleName("메뉴 열기");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(page.getByRole("button", { name: "모든 공고", exact: true })).toHaveCount(0);
  await expect(page.locator(".calendar-grid")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await opener.click();
  await expect(opener).toHaveAttribute("aria-expanded", "true");
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await expect.poll(() => page.locator("main").evaluate(main => !!main.closest("[inert]"))).toBe(true);
  await expectFocusInsideSidebar(page);
  for (let index = 0; index < 8; index++) {
    await page.keyboard.press("Tab");
    await expectFocusInsideSidebar(page);
  }
  for (let index = 0; index < 3; index++) {
    await page.keyboard.press("Shift+Tab");
    await expectFocusInsideSidebar(page);
  }
  await page.screenshot({ path: "test-results/sidebar-mobile.png", fullPage: false });

  await panel.getByRole("button", { name: "모든 공고", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("모든 공고");
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await expect(opener).toBeFocused();
  await expect.poll(() => page.locator("main").evaluate(main => !!main.closest("[inert]"))).toBe(false);
  await page.getByRole("button", { name: "공고 등록", exact: true }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test("mobile drawer closes with Escape, outside click, and its close button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const panel = sidebar(page);
  const opener = page.locator(".topbar button").first();
  await opener.click();
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(opener).toBeFocused();

  await opener.click();
  await expect(panel).toHaveAttribute("data-expanded", "true");
  await expect(page.getByRole("button", { name: "메뉴 바깥 영역 닫기", exact: true })).toHaveCount(1);
  await page.mouse.click(370, 400);
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(opener).toBeFocused();

  await opener.click();
  await panel.getByRole("button", { name: "메뉴 닫기", exact: true }).click();
  await expect(panel).toHaveAttribute("data-expanded", "false");
  await expect(opener).toBeFocused();
  await expect.poll(() => page.locator("main").evaluate(main => !!main.closest("[inert]"))).toBe(false);
});