import { expect as playwrightExpect, test } from "@playwright/test";

test.skip(!process.env.ROUTE_AGENT_MVP_E2E, "Start the loopback Agent MVP demo to run these tests.");
test.describe.configure({ timeout: 90_000 });
const expect = playwrightExpect.configure({ timeout: 20_000 });

test("replays a posting, approves it into the Agent demo calendar, and updates the same item", async ({ page, browser, baseURL }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "검토 목록 열기" }).click();
  await expect(page.getByRole("heading", { name: "검토 목록", exact: true, level: 1 })).toBeVisible();
  const next = page.getByRole("button", { name: "다음 예시" });
  await next.click();
  const discovered = page.getByRole("article", { name: "API 개발 공고 발견" });
  await expect(discovered.getByText("승인 대기")).toBeVisible();
  await expect(discovered.getByText("필수 자격", { exact: true })).toBeVisible();
  await expect(discovered.getByText("역량 적합성", { exact: true })).toBeVisible();
  await expect(discovered.getByText("선호 적합성", { exact: true })).toBeVisible();
  await expect(discovered.getByText("공고 요구사항", { exact: true })).toBeVisible();
  await expect(discovered.getByText("프로필 근거", { exact: true })).toBeVisible();
  await discovered.getByText("원문 검증 결과와 인용").click();
  await expect(discovered.getByText("필수: 학사 이상").first()).toBeVisible();
  await expect(discovered.getByText("지원 자격 충족")).toBeVisible();
  await discovered.getByRole("button", { name: /승인 및 .*반영/ }).click();
  await expect(discovered.getByText("실행 완료")).toBeVisible();
  await expect(discovered.getByRole("button", { name: "기존 ROUTE 공고로 가져오기" })).toHaveCount(0);
  const data = await (await page.request.get("/api/agent-demo")).json();
  expect(data.jobs).toHaveLength(1);
  const runId = data.approvals[0].run_id;
  const repeat = await page.request.post("/api/agent-demo", {
    headers: { origin: baseURL! }, data: { action: "approve", runId },
  });
  expect(repeat.ok()).toBe(true);
  const other = await browser.newContext({ baseURL });
  try {
    const cross = await other.request.post("/api/agent-demo", {
      headers: { origin: baseURL! }, data: { action: "approve", runId },
    });
    expect(cross.status()).toBe(404);
    const isolated = await (await other.request.get("/api/agent-demo")).json();
    expect(isolated.jobs).toEqual([]);
    expect(isolated.runs).toEqual([]);
  } finally { await other.close(); }

  await next.click();
  await expect(page.locator(".agent-review-item").filter({ hasText: "동일한 공고 및 사용자 상태를 이미 평가했습니다." })).toHaveCount(0);
  await page.locator("#app-navigation").getByRole("link", { name: "에이전트 실행 기록", exact: true }).click();
  await expect(page.locator(".agent-run-row").filter({ hasText: "침묵" })).toBeVisible();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await next.click();
  const revised = page.getByRole("article", { name: "API 개발 공고 변경" });
  await expect(revised.getByLabel("변경된 마감")).toHaveText(/2099-03-31.*2099-04-07/);
  await revised.getByRole("button", { name: /승인 및 .*반영/ }).click();
  await expect(revised.getByText("실행 완료")).toBeVisible();
  const updated = await (await page.request.get("/api/agent-demo")).json();
  expect(updated.jobs).toHaveLength(1);
  expect(updated.jobs[0].id).toBe(data.jobs[0].id);
  expect(updated.jobs[0].deadlineDate).toBe("2099-04-07");
});

test("automatic replay emits the first event without an analysis request from the browser", async ({ page }) => {
  await page.goto("/review");
  await page.getByRole("button", { name: "예시 흐름 보기" }).click();
  await expect(page.getByRole("article", { name: "API 개발 공고 발견" }).getByText("승인 대기")).toBeVisible();
});

test("shared navigation opens Agent sections and keeps ROUTE views reachable on desktop and mobile", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "홈" })).toBeVisible();
  await page.getByRole("link", { name: "검토 목록 열기" }).click();
  await expect(page).toHaveURL(/\/review$/);
  await expect(page.getByRole("heading", { name: "검토 목록", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "채용 기회 탐색" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "내 프로필" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "지원 마감 캘린더" })).toHaveCount(0);

  await page.locator("#app-navigation").getByRole("link", { name: "채용 기회 탐색", exact: true }).click();
  await expect(page).toHaveURL(/\/opportunities$/);
  await expect(page.getByRole("heading", { name: "채용 기회 탐색", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "검토 목록" })).toHaveCount(0);
  await page.locator("#app-navigation").getByRole("link", { name: "홈", exact: true }).click();
  await expect(page.getByRole("heading", { name: "홈", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/opportunities$/);
  await page.locator("#app-navigation").getByRole("link", { name: "내 프로필", exact: true }).click();
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByRole("button", { name: "샘플 프로필 불러오기" })).toBeVisible();
  await expect(page.locator("#app-navigation .sidebar-link[aria-current='page']")).toHaveCount(1);
  const bounds = await page.evaluate(() => ({
    sidebar: document.querySelector("#app-navigation")!.getBoundingClientRect(),
    main: document.querySelector(".main-shell")!.getBoundingClientRect(),
  }));
  expect(bounds.main.left).toBeGreaterThanOrEqual(bounds.sidebar.right);
  await page.getByRole("button", { name: "샘플 프로필 불러오기" }).click();
  await page.getByRole("button", { name: "프로필 저장" }).click();
  await expect(page.getByText("프로필을 저장했습니다.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("보유 기술 1")).toHaveValue("Python");
  await page.getByRole("link", { name: "지원 캘린더", exact: true }).click();
  await expect(page).toHaveURL(/\/?view=calendar$/);
  await expect(page.getByRole("heading", { name: "지원 캘린더" })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/profile");
  await expect(page.getByRole("button", { name: "메뉴 열기" })).toBeVisible();
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByRole("link", { name: "에이전트 실행 기록", exact: true }).click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(page.getByRole("heading", { name: "에이전트 실행 기록", level: 1 })).toBeVisible();
  await expect(page.locator("body")).not.toHaveCSS("overflow-x", "scroll");
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.locator("#app-navigation").getByRole("link", { name: "홈", exact: true }).click();
  await expect(page.getByRole("heading", { name: "홈", level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "메뉴 열기" })).toBeVisible();
  await page.getByRole("button", { name: "메뉴 열기" }).click();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await expect(page).toHaveURL(/\?view=settings$/);
  await expect(page.getByRole("button", { name: "저장 공고 내보내기" })).toBeDisabled();
  await page.reload();
  await expect(page.getByRole("heading", { name: "설정", level: 1 })).toBeVisible();
});

test("profile supports card and tag edits, removal, save, and restore", async ({ page }) => {
  await page.goto("/profile");
  await page.getByRole("button", { name: "샘플 프로필 불러오기" }).click();
  await page.getByLabel("보유 기술 1").fill("Python 3");
  await page.getByRole("button", { name: "프로젝트 추가" }).click();
  const cards = page.locator(".profile-experience-card");
  await expect(cards).toHaveCount(3);
  await cards.nth(2).getByLabel("항목명").fill("UI 개선 실습");
  await cards.nth(2).getByLabel("수행 업무 및 주요 기여").fill("공고 목록 입력 화면 구성");
  await cards.first().getByRole("button", { name: "학부 연구 경험 삭제" }).click();
  await expect(cards).toHaveCount(2);
  await page.getByRole("button", { name: "프로필 저장" }).click();
  await expect(page.getByRole("status").filter({ hasText: "프로필을 저장했습니다" })).toBeVisible();
  const stored = await (await page.request.get("/api/agent-demo?view=profile")).json();
  expect(stored.skills).toContain("Python 3");
  expect(stored.experience).toHaveLength(2);
  expect(stored.experience.some((item: string) => item.includes("[프로젝트] UI 개선 실습"))).toBe(true);
  await page.reload();
  await expect(page.getByLabel("보유 기술 1")).toHaveValue("Python 3");
  await expect(page.locator(".profile-experience-card").nth(1).getByLabel("항목명")).toHaveValue("UI 개선 실습");
});

test("superseded and rejected proposals never create calendar entries", async ({ page }) => {
  await page.goto("/review");
  const next = page.getByRole("button", { name: "다음 예시" });
  const pending = page.getByRole("article", { name: "API 개발 공고 발견" }).filter({ hasText: "승인 대기" });
  await next.click();
  await expect(pending).toBeVisible();
  await next.click();
  await expect(page.locator(".agent-review-item").filter({ hasText: "동일한 공고 및 사용자 상태를 이미 평가했습니다." })).toHaveCount(0);
  await page.locator("#app-navigation").getByRole("link", { name: "에이전트 실행 기록", exact: true }).click();
  await expect(page.locator(".agent-run-row").filter({ hasText: "침묵" })).toBeVisible();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await next.click();
  const revised = page.getByRole("article", { name: "API 개발 공고 변경" });
  await expect(revised.getByText("승인 대기")).toBeVisible();
  await page.locator(".agent-review-item").filter({ hasText: "API 개발" }).nth(1).click();
  await pending.getByRole("button", { name: /승인 및 .*반영/ }).click();
  await expect(page.getByRole("article", { name: "API 개발 공고 발견" }).getByText("실행 실패")).toBeVisible();
  await page.locator(".agent-review-item").filter({ hasText: "2099-03-31" }).first().click();
  await revised.getByRole("button", { name: "거절" }).click();
  await expect(revised.getByText("거절", { exact: true })).toBeVisible();
});

test("stores distinct posting sources, runs offline assessment, and re-evaluates a changed profile", async ({ page }) => {
  await page.goto("/opportunities");
  await page.getByText("공고 직접 입력", { exact: true }).click();
  await page.getByLabel("입력 방법").selectOption("separate");
  await page.getByLabel("출처 URL").fill("https://jobs.example.test/agent-input");
  await page.getByLabel("기업명").fill("테스트 기업");
  await page.getByLabel("공고명").fill("Backend Engineer");
  await page.getByRole("textbox", { name: "플랫폼 요약", exact: true }).fill("플랫폼 학력 요약");
  await page.getByRole("textbox", { name: "공식 JD", exact: true }).fill("필수: 학사 학위\n우대: 프로젝트 경험");
  await page.getByRole("button", { name: "공고 저장" }).click();
  const list = page.getByRole("region", { name: "가져온 공고" });
  await expect(list.getByText("Backend Engineer")).toBeVisible();
  await list.getByRole("button", { name: "자료와 버전" }).click();
  const snapshot = page.getByRole("region", { name: "공고 자료 상세" });
  await snapshot.getByText("수집 요약", { exact: true }).click();
  await expect(snapshot.getByText("플랫폼 학력 요약")).toBeVisible();
  await snapshot.getByText(/사용자 제공 JD/).click();
  await expect(snapshot.getByText(/필수: 학사 학위/)).toBeVisible();
  await list.getByRole("button", { name: "평가 실행" }).click();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await page.locator(".agent-review-item").filter({ hasText: "Backend Engineer" }).click();
  await expect(page.getByRole("article", { name: "Backend Engineer 공고 발견" }).getByText("확인 필요", { exact: true })).toBeVisible();

  await page.locator("#app-navigation").getByRole("link", { name: "내 프로필", exact: true }).click();
  await page.getByRole("button", { name: "샘플 프로필 불러오기" }).click();
  await expect(page.getByLabel("최종 학력")).toHaveValue("학사");
  await page.getByLabel("최종 학력").fill("학사");
  await page.getByLabel("전공", { exact: true }).fill("전산");
  await page.getByLabel("희망 근무 지역 1").fill("인천");
  await page.getByRole("button", { name: "프로필 저장" }).click();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await expect(page.getByRole("article", { name: "Backend Engineer 프로필 변경" })).toBeVisible();
  await expect(page.getByText("전산", { exact: true })).toHaveCount(0);

  await page.locator("#app-navigation").getByRole("link", { name: "채용 기회 탐색", exact: true }).click();
  await page.getByText("공고 직접 입력", { exact: true }).click();
  await page.getByLabel("입력 방법").selectOption("import");
  await page.getByRole("textbox", { name: "공고 JSON", exact: true }).fill(JSON.stringify([
    { title: "추가 AI 공고", source_url: "https://jobs.example.test/ai", documents: [{ text: "필수: Python" }] },
    { title: "추가 인턴 공고", source_url: "https://jobs.example.test/intern", documents: [{ text: "인턴 경험 우대" }] },
  ]));
  await page.getByRole("checkbox", { name: "가져온 후 자동 평가" }).check();
  await page.getByRole("button", { name: "공고 저장" }).click();
  await expect(list.getByText("추가 AI 공고")).toBeVisible();
  await expect(list.getByText("추가 인턴 공고")).toBeVisible();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await page.locator(".agent-review-item").filter({ hasText: "추가 AI 공고" }).click();
  await expect(page.getByRole("article", { name: "추가 AI 공고 공고 발견" }).getByText("확인 필요", { exact: true })).toBeVisible();
  await page.locator(".agent-review-item").filter({ hasText: "추가 인턴 공고" }).click();
  await expect(page.getByRole("article", { name: "추가 인턴 공고 공고 발견" }).getByText("확인 필요", { exact: true })).toBeVisible();
});

test("shows adaptive offline search evidence and approves a discovered role", async ({ page }) => {
  await page.goto("/opportunities");
  const search = page.getByRole("region", { name: "채용 기회 탐색" });
  await search.getByRole("textbox", { name: "검색 키워드" }).fill("AI, 개발");
  await search.getByRole("button", { name: "채용 기회 탐색" }).click();
  await expect(search.getByRole("status")).toContainText("오프라인 검색");
  await expect(search.getByText("최종 행동 결정", { exact: true })).toBeVisible();
  await search.getByText("검색어별 세부 과정").click();
  await expect(search.getByRole("listitem").filter({ hasText: /다른 출처 검색\s+ML Platform/ })).toBeVisible();
  await expect(search.getByText("API 개발 · ML Platform", { exact: true })).toBeVisible();
  await search.getByRole("link", { name: "검토 결과 보기 →" }).click();
  await expect(page).toHaveURL(/\/review#assessment-/);
  const discovered = page.getByRole("article", { name: "API 개발 공고 발견" });
  await discovered.getByRole("button", { name: /승인 및 .*반영/ }).click();
  await expect(discovered.getByText("실행 완료")).toBeVisible();
  expect((await (await page.request.get("/api/agent-demo")).json()).jobs).toHaveLength(1);
});

test("explicitly imports a confirmed approved proposal into ROUTE storage for dashboard, calendar, and optimizer", async ({ page }) => {
  await page.route("**/api/agent-demo", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.searchParams.has("view") || url.searchParams.has("jobId")) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const state = await response.json() as {
      runs?: { assessment: Record<string, unknown> }[];
      approvals?: { draft: (Record<string, unknown> & { deadlineDate: string | null }) | null }[];
    };
    if (state.runs?.length) {
      const future = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
      const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
      }).formatToParts(future).map(part => [part.type, part.value]));
      const deadlineDate = `${parts.year}-${parts.month}-${parts.day}`;
      state.runs = state.runs.map(run => ({ ...run, assessment: { ...run.assessment, source_status: "confirmed" } }));
      state.approvals = state.approvals?.map(item => item.draft
        ? { ...item, draft: { ...item.draft, deadlineDate } } : item);
    }
    await route.fulfill({ response, json: state });
  });

  await page.goto("/");
  await page.getByRole("link", { name: "검토 목록 열기" }).click();
  await page.locator("#app-navigation").getByRole("link", { name: "내 프로필", exact: true }).click();
  await page.getByRole("button", { name: "샘플 프로필 불러오기" }).click();
  await page.locator('select[name="graduation_status"]').selectOption("expected");
  await page.locator('input[name="expected_graduation"]').fill("2027-02");
  await page.locator('input[name="education"]').fill("학사");
  await page.locator('input[name="major"]').fill("컴퓨터공학");
  await page.getByLabel("보유 기술 1").fill("Python");
  await page.getByLabel("희망 직무 1").fill("AI Engineer");
  await page.getByRole("button", { name: "프로필 저장" }).click();
  await expect(page.getByText("프로필을 저장했습니다.", { exact: true })).toBeVisible();
  await page.locator("#app-navigation").getByRole("link", { name: "채용 기회 탐색", exact: true }).click();
  const search = page.getByRole("region", { name: "채용 기회 탐색" });
  await search.getByLabel("검색 키워드").fill("qzxv non-existent marine astrophysics");
  await search.getByRole("button", { name: "채용 기회 탐색" }).click();
  await expect(search.getByRole("status")).toContainText("오프라인 검색");
  await search.getByText("검색어별 세부 과정").click();
  await expect(search.getByRole("listitem").filter({ hasText: /첫 검색.*qzxv/ })).toContainText("검색 결과 없음");
  await expect(search.getByRole("listitem").filter({ hasText: /범위 확장/ }).first()).toBeVisible();
  await page.locator("#app-navigation").getByRole("link", { name: "검토 목록", exact: true }).click();
  await page.getByRole("button", { name: "다음 예시" }).click();
  const card = page.getByRole("article", { name: "API 개발 공고 발견" });
  await expect(card.getByText("승인 대기")).toBeVisible();
  await card.locator("summary", { hasText: "원문 검증 결과와 인용" }).first().click();
  await expect(card.getByText("필수: 학사 이상").first()).toBeVisible();
  await card.getByRole("button", { name: "승인 및 ROUTE 캘린더 반영" }).click();
  await expect(card.getByText("실행 완료")).toBeVisible();
  await expect(card.getByRole("button", { name: "ROUTE 캘린더에 등록 완료" })).toBeDisabled();
  await expect(card.locator(".agent-route-result [role='status']")).toContainText("ROUTE 지원 캘린더에 등록했습니다");
  await expect(card.getByRole("link", { name: "ROUTE 지원 캘린더에서 확인" })).toBeVisible();
  await page.reload();
  await expect(card.getByRole("button", { name: "ROUTE 캘린더에 등록 완료" })).toBeDisabled();

  await page.goto("/");
  await page.getByRole("button", { name: "지원 캘린더" }).click();
  await expect(page.getByRole("heading", { name: "다가오는 마감" })).toBeVisible();
  await expect(page.getByRole("button", { name: /ROUTE 가상 채용 API 개발/ })).toBeVisible();
  await page.getByRole("button", { name: "모든 공고" }).click();
  await expect(page.getByRole("checkbox", { name: "ROUTE 가상 채용 API 개발 비교 선택" })).toBeVisible();
  await page.getByRole("button", { name: "공고 등록" }).click();
  await page.getByRole("button", { name: /직접 입력하기/ }).click();
  await page.getByLabel("기업명", { exact: true }).fill("ROUTE 연습");
  await page.getByLabel("직무", { exact: true }).fill("테스트 개발자");
  await page.getByLabel("마감 상태").selectOption("scheduled");
  await page.locator('input[type="date"]').last().fill("2099-04-20");
  await page.locator('input[type="time"]').fill("18:00");
  await page.getByLabel("원본 공고 URL").fill("https://jobs.example.test/manual-optimizer-practice");
  await page.getByRole("button", { name: "확인 후 등록" }).click();
  await expect(page.getByRole("status")).toContainText("캘린더에 공고를 등록했습니다");
  await page.getByRole("button", { name: "모든 공고" }).click();
  await page.getByRole("checkbox", { name: "ROUTE 가상 채용 API 개발 비교 선택" }).check();
  await page.getByRole("checkbox", { name: "ROUTE 연습 테스트 개발자 비교 선택" }).check();
  await page.getByRole("button", { name: "선택한 공고 비교하기" }).click();
  await page.getByLabel("ROUTE 가상 채용 준비 시간").fill("4");
  await page.getByLabel("ROUTE 가상 채용 우선순위 점수").fill("80");
  await page.getByLabel("ROUTE 연습 준비 시간").fill("3");
  await page.getByLabel("ROUTE 연습 우선순위 점수").fill("70");
  await page.getByLabel("하루 가용 시간").fill("3");
  await page.getByLabel("오늘 남은 시간").fill("2");
  await page.getByRole("button", { name: "비교하기" }).click();
  await expect(page.getByRole("heading", { name: "비교 결과" })).toBeVisible();
  await expect(page.getByRole("region", { name: "추천 지원 조합" })).toBeVisible();

  await page.reload();
  await page.getByRole("button", { name: "지원 캘린더" }).click();
  await expect(page.getByRole("button", { name: /ROUTE 가상 채용 API 개발/ })).toBeVisible();
  const localData = await page.evaluate(() => ({
    jobs: JSON.parse(localStorage.getItem("deadline-note:jobs:v1") ?? "{}").jobs ?? [],
    links: JSON.parse(localStorage.getItem("route:agent-proposal-links:v1") ?? "[]"),
  }));
  expect(localData.jobs).toHaveLength(2);
  expect(localData.links).toHaveLength(1);
  expect(localData.links[0].jobId).toBe(localData.jobs[0].id);
});
