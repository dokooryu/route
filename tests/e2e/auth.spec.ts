import { expect, test, type Page, type Route } from "@playwright/test";
import type { Job } from "../../src/lib/model";
import type { OptimizationInput, OptimizationResult } from "../../src/lib/optimization/types";

const NOW = "2026-12-02T00:00:00.000Z";
const STORAGE_KEY = "deadline-note:jobs:v1";
const PASSWORD = "Route-e2e-only-password!";
const ACCOUNT_A = { id: "11111111-1111-4111-8111-111111111111", email: "account-a@example.test" };
const ACCOUNT_B = { id: "22222222-2222-4222-8222-222222222222", email: "account-b@example.test" };
type Account = typeof ACCOUNT_A;
type Row = {
  id: string; user_id: string; company: string; position: string;
  deadline_date: string | null; deadline_time: string | null; deadline_status: string;
  source_url: string; source_url_key: string; estimated_hours: number | null; priority_score: number | null;
  created_at: string; updated_at: string;
};
function row(id: string, account: Account, company: string): Row {
  const sourceUrl = "https://example.com/jobs/" + id;
  return { id, user_id: account.id, company, position: "개발자", deadline_date: "2026-12-10",
    deadline_time: "18:00:00", deadline_status: "scheduled", source_url: sourceUrl,
    source_url_key: sourceUrl, estimated_hours: 2, priority_score: 6, created_at: NOW, updated_at: NOW };
}
const A_ROWS = [
  row("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1", ACCOUNT_A, "계정A기업"),
  row("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2", ACCOUNT_A, "계정A비교기업"),
];
const B_ROWS = [row("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1", ACCOUNT_B, "계정B기업")];
function localJob(id: string, company: string, sourceUrl = "https://example.com/local/" + id): Job {
  return { id, company, position: "개발자", deadlineDate: "2026-12-10", deadlineTime: null,
    deadlineStatus: "scheduled", sourceUrl, estimatedHours: 2.5, priorityScore: 70,
    createdAt: NOW, updatedAt: NOW };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function gate() {
  return { started: deferred(), release: deferred(), finished: deferred() };
}
function user(account: Account) {
  return { ...account, aud: "authenticated", role: "authenticated", app_metadata: { provider: "email", providers: ["email"] },
    user_metadata: {}, identities: [], created_at: NOW, updated_at: NOW, email_confirmed_at: NOW, is_anonymous: false };
}
function accessToken(account: Account) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  return encode({ alg: "HS256", typ: "JWT" }) + "." + encode({
    iss: "https://route-test.supabase.co/auth/v1", sub: account.id, aud: "authenticated",
    role: "authenticated", email: account.email, iat: now, exp: now + 3600,
    session_id: account.id,
  }) + "." + Buffer.from("route-e2e-signature").toString("base64url");
}
async function json(route: Route, status: number, body: unknown, headers: Record<string, string> = {}) {
  await route.fulfill({ status, headers: {
    "Access-Control-Allow-Origin": route.request().headers().origin ?? "*",
    "Access-Control-Allow-Headers": route.request().headers()["access-control-request-headers"] ?? "authorization,apikey,content-type,x-client-info,prefer,range,range-unit,accept,x-supabase-api-version", "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
    ...headers,
  }, json: body });
}
async function mockSupabase(page: Page) {
  const accounts = [ACCOUNT_A, ACCOUNT_B];
  const tokens = new Map(accounts.map(account => [accessToken(account), account]));
  const rows = new Map<string, Row[]>([[ACCOUNT_A.id, structuredClone(A_ROWS)], [ACCOUNT_B.id, structuredClone(B_ROWS)]]);
  const writes: Array<{ userId: string; path: string; method: string; body: Record<string, unknown> }> = [];
  const violations: string[] = [];
  const blockedAuthWrites: string[] = [];
  const heldReads = new Map<string, ReturnType<typeof gate>>();
  const failingReads = new Set<string>();
  const accountFor = (route: Route) => tokens.get((route.request().headers().authorization ?? "").replace(/^Bearer /i, ""));
  const session = (account: Account) => ({
    access_token: [...tokens].find(([, value]) => value.id === account.id)![0],
    token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: "e2e-refresh-" + account.id, user: user(account),
  });
  // Every browser Auth/REST request is intercepted: tests never register real users, send mail, or write a live project.
  await page.route("**/auth/v1/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === "OPTIONS") return json(route, 200, {});
    if (url.pathname.endsWith("/token")) {
      const body = request.postDataJSON() as { email?: string; password?: string; refresh_token?: string };
      const account = accounts.find(value => body.email === value.email && body.password === PASSWORD)
        ?? accounts.find(value => body.refresh_token === "e2e-refresh-" + value.id);
      return account ? json(route, 200, session(account))
        : json(route, 400, { code: "invalid_credentials", error_code: "invalid_credentials", msg: "Invalid login credentials" });
    }
    if (url.pathname.endsWith("/user") && request.method() === "GET") {
      const account = accountFor(route);
      return account ? json(route, 200, user(account)) : json(route, 401, { code: "bad_jwt", msg: "Invalid JWT" });
    }
    if (url.pathname.endsWith("/logout")) return json(route, 200, {});
    blockedAuthWrites.push(request.method() + " " + url.pathname);
    return json(route, 403, { code: "e2e_blocked", msg: "Unexpected auth request blocked by E2E mock" });
  });
  await page.route("**/rest/v1/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === "OPTIONS") return json(route, 200, {});
    const account = accountFor(route);
    if (!account) return json(route, 401, { code: "PGRST301", message: "Login required" });
    if (url.pathname.endsWith("/rpc/route_save_job_preparation") && request.method() === "POST") {
      const body = request.postDataJSON() as { items: Array<{ id: string; updated_at: string; estimated_hours: number; priority_score: number }> };
      const owned = rows.get(account.id)!;
      if (body.items.some(item => !owned.some(value => value.id === item.id && value.updated_at === item.updated_at))) {
        return json(route, 400, { code: "P0001", message: "공고가 다른 화면에서 변경되었습니다." });
      }
      const updated = owned.map(value => {
        const item = body.items.find(input => input.id === value.id);
        return item ? { ...value, estimated_hours: item.estimated_hours, priority_score: item.priority_score,
          updated_at: "2026-12-02T00:00:01.000000+00:00" } : value;
      });
      rows.set(account.id, updated);
      return json(route, 200, updated);
    }
    if (!url.pathname.endsWith("/jobs")) {
      violations.push("Unexpected REST endpoint " + url.pathname);
      return json(route, 404, { message: "Unexpected REST endpoint" });
    }
    const ownerFilter = url.searchParams.get("user_id");
    if (request.method() !== "POST" && ownerFilter !== "eq." + account.id) {
      violations.push("Missing or wrong user_id filter for " + account.email);
      return json(route, 403, { message: "Wrong account filter" });
    }
    const owned = rows.get(account.id)!;
    if (request.method() === "GET") {
      if (failingReads.delete(account.id)) return json(route, 400, { code: "42501", message: "E2E read failure" });
      const snapshot = structuredClone(owned);
      const hold = heldReads.get(account.id);
      if (hold) {
        heldReads.delete(account.id); hold.started.resolve();
        await hold.release.promise;
        try { await json(route, 200, snapshot); } catch { /* Account switch may abort the old request. */ }
        finally { hold.finished.resolve(); }
        return;
      }
      return json(route, 200, snapshot);
    }
    const value = request.postDataJSON() as Record<string, unknown> | Record<string, unknown>[];
    const body = (Array.isArray(value) ? value[0] : value) ?? {};
    writes.push({ userId: account.id, path: url.pathname, method: request.method(), body });
    if (request.method() === "POST") {
      if (body.user_id !== account.id) {
        violations.push("Inserted user_id does not match the signed-in account");
        return json(route, 403, { code: "42501", message: "RLS rejected insert" });
      }
      if (owned.some(value => value.source_url_key === body.source_url_key)) {
        return json(route, 409, { code: "23505", message: "duplicate key value violates unique constraint" });
      }
      const inserted = { ...body, id: body.id ?? crypto.randomUUID(), created_at: NOW, updated_at: NOW } as Row;
      rows.set(account.id, [...owned, inserted]);
      return json(route, 201, request.headers().accept?.includes("vnd.pgrst.object") ? inserted : [inserted]);
    }
    const id = url.searchParams.get("id")?.replace(/^eq\./, "");
    const current = owned.find(value => value.id === id);
    if (request.method() === "PATCH" && current) {
      const updated = { ...current, ...body, updated_at: NOW } as Row;
      rows.set(account.id, owned.map(value => value.id === id ? updated : value));
      return json(route, 200, request.headers().accept?.includes("vnd.pgrst.object") ? updated : [updated]);
    }
    if (request.method() === "DELETE") {
      rows.set(account.id, owned.filter(value => value.id !== id));
      return json(route, 200, []);
    }
    return json(route, 404, { message: "No matching row" });
  });
  return {
    writes, violations, blockedAuthWrites,
    failNextReadFor(account: Account) { failingReads.add(account.id); },
    holdNextReadFor(account: Account) { const hold = gate(); heldReads.set(account.id, hold); return hold; },
  };
}
async function seedLocal(page: Page, jobs: Job[]) {
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript(({ key, values }) => {
    if (!localStorage.getItem("auth-e2e-seeded")) {
      localStorage.setItem(key, JSON.stringify({ version: 1, jobs: values }));
      localStorage.setItem("auth-e2e-seeded", "1");
    }
  }, { key: STORAGE_KEY, values: jobs });
}
async function openLogin(page: Page) {
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "로그인", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}
async function signIn(page: Page, account: Account) {
  const dialog = await openLogin(page);
  await dialog.getByLabel("이메일", { exact: true }).fill(account.email);
  await dialog.getByLabel("비밀번호", { exact: true }).fill(PASSWORD);
  await dialog.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".account-email")).toHaveText(account.email);
}
async function allJobs(page: Page) {
  await page.getByRole("button", { name: /모든 공고/ }).click();
}
function expectSafeMock(mock: Awaited<ReturnType<typeof mockSupabase>>) {
  expect(mock.violations).toEqual([]);
  expect(mock.blockedAuthWrites).toEqual([]);
}

test("login and cloud-read failures preserve inputs, clear guest rows, and allow retry", async ({ page }) => {
  const mock = await mockSupabase(page);
  mock.failNextReadFor(ACCOUNT_A);
  await seedLocal(page, [localJob("local-only", "로컬전용기업")]);
  await page.goto("/");
  await allJobs(page);
  await expect(page.locator(".job-row")).toContainText("로컬전용기업");
  const dialog = await openLogin(page);
  await dialog.getByLabel("이메일", { exact: true }).fill(ACCOUNT_A.email);
  await dialog.getByLabel("비밀번호", { exact: true }).fill("incorrect-password");
  await dialog.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog.getByLabel("이메일", { exact: true })).toHaveValue(ACCOUNT_A.email);
  await expect(dialog.getByLabel("비밀번호", { exact: true })).toHaveValue("incorrect-password");
  await dialog.getByLabel("비밀번호", { exact: true }).fill(PASSWORD);
  await dialog.getByRole("button", { name: "로그인", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".account-email")).toHaveText(ACCOUNT_A.email);
  await expect(page.getByRole("button", { name: "다시 읽기", exact: true })).toBeVisible();
  await expect(page.locator(".job-row").filter({ hasText: "로컬전용기업" })).toHaveCount(0);
  await page.getByRole("button", { name: "다시 읽기", exact: true }).click();
  await allJobs(page);
  await expect(page.locator(".job-row")).toHaveCount(2);
  await expect(page.locator(".job-row").filter({ hasText: "계정A기업" })).toHaveCount(1);
  await expect(page.locator(".job-row").filter({ hasText: "계정B기업" })).toHaveCount(0);
  expect(mock.writes).toHaveLength(0);
  expectSafeMock(mock);
});

test("local import is explicit, skips normalized URL duplicates, and preserves the local source", async ({ page }) => {
  const mock = await mockSupabase(page);
  page.on("dialog", dialog => dialog.accept());
  const local = [
    localJob("local-duplicate", "중복로컬기업", A_ROWS[0].source_url + "?utm_source=legacy"),
    localJob("local-import", "가져올기업"),
  ];
  await seedLocal(page, local);
  await page.goto("/");
  const original = await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY);
  await signIn(page, ACCOUNT_A);
  await allJobs(page);
  await expect(page.locator(".job-row")).toHaveCount(2);
  expect(mock.writes).toHaveLength(0);
  await page.getByRole("button", { name: "기존 공고 가져오기", exact: true }).click();
  await expect(page.locator(".job-row").filter({ hasText: "가져올기업" })).toHaveCount(1);
  await expect(page.locator(".job-row")).toHaveCount(3);
  const inserts = mock.writes.filter(write => write.method === "POST");
  expect(inserts).toHaveLength(1);
  expect(inserts[0].body).toMatchObject({
    user_id: ACCOUNT_A.id, company: "가져올기업", estimated_hours: 2.5, priority_score: 70,
    deadline_time: null, source_url_key: local[1].sourceUrl,
  });
  expect(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY)).toBe(original);
  await page.getByRole("button", { name: "기존 공고 가져오기", exact: true }).click();
  await expect(page.getByRole("button", { name: "기존 공고 가져오기", exact: true })).toBeEnabled();
  await expect(page.locator(".job-row")).toHaveCount(3);
  expect(mock.writes.filter(write => write.method === "POST")).toHaveLength(1);
  expect(await page.evaluate(key => localStorage.getItem(key), STORAGE_KEY)).toBe(original);
  expectSafeMock(mock);
});

test("an account A list response arriving after logout and account B login is discarded", async ({ page }) => {
  const mock = await mockSupabase(page);
  const hold = mock.holdNextReadFor(ACCOUNT_A);
  await seedLocal(page, [localJob("guest", "게스트기업")]);
  await page.goto("/");
  await signIn(page, ACCOUNT_A);
  await hold.started.promise;
  await page.getByRole("button", { name: "로그아웃", exact: true }).click();
  await expect(page.getByRole("button", { name: "로그인", exact: true })).toBeVisible();
  await signIn(page, ACCOUNT_B);
  await allJobs(page);
  await expect(page.locator(".job-row")).toContainText("계정B기업");
  hold.release.resolve();
  await hold.finished.promise;
  await allJobs(page);
  await expect(page.locator(".job-row")).toHaveCount(1);
  await expect(page.locator(".job-row")).toContainText("계정B기업");
  await expect(page.locator(".job-row").filter({ hasText: /계정A|게스트기업/ })).toHaveCount(0);
  expectSafeMock(mock);
});

test("a pending comparison from the previous account cannot expose results in the new account", async ({ page }) => {
  const mock = await mockSupabase(page);
  const calculation = gate();
  await page.route("**/api/optimize", async route => {
    const input = route.request().postDataJSON() as OptimizationInput;
    calculation.started.resolve();
    await calculation.release.promise;
    const result: OptimizationResult = {
      recommendedIds: input.candidates.map(value => value.id), excluded: [],
      totalScore: input.candidates.reduce((total, value) => total + value.priorityScore, 0),
      totalHours: input.candidates.reduce((total, value) => total + value.estimatedHours, 0),
      checkpoints: [], stats: { visitedNodes: 3, prunedNodes: 0 },
    };
    try { await route.fulfill({ json: { result } }); } catch { /* The old comparison should abort on account switch. */ }
    finally { calculation.finished.resolve(); }
  });
  await seedLocal(page, []);
  await page.goto("/");
  await signIn(page, ACCOUNT_A);
  await allJobs(page);
  await page.getByRole("checkbox", { name: "계정A기업 개발자 비교 선택", exact: true }).check();
  await page.getByRole("checkbox", { name: "계정A비교기업 개발자 비교 선택", exact: true }).check();
  await page.getByRole("button", { name: "선택한 공고 비교하기", exact: true }).click();
  await page.getByLabel("하루 가용 시간", { exact: true }).fill("6");
  await page.getByLabel("오늘 남은 시간", { exact: true }).fill("6");
  await page.getByRole("button", { name: "비교하기", exact: true }).click();
  await calculation.started.promise;
  await page.getByRole("button", { name: "로그아웃", exact: true }).click();
  await expect(page.getByRole("button", { name: "로그인", exact: true })).toBeVisible();
  await signIn(page, ACCOUNT_B);
  await page.getByRole("button", { name: "지원 조합 비교", exact: true }).click();
  await expect(page.locator(".comparison-workspace")).toContainText("계정B기업");
  calculation.release.resolve();
  await calculation.finished.promise;
  await page.getByRole("tab", { name: "직접 선택", exact: true }).click();
  await expect(page.getByRole("region", { name: "비교 결과", exact: true })).toHaveCount(0);
  await expect(page.locator(".comparison-workspace")).not.toContainText("계정A기업");
  await expect(page.getByRole("checkbox", { name: "계정B기업 개발자 비교 선택", exact: true })).not.toBeChecked();
  expectSafeMock(mock);
});
