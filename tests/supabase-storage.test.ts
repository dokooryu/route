import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SupabaseJobRepository } from "@/lib/storage/supabase-job-repository";
import { emptyDraft } from "@/lib/model";
import { normalizeSourceUrl } from "@/lib/url";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const STAMP = "2026-12-02T00:00:00.123456+00:00";
const draft = () => ({ ...emptyDraft("https://example.com/jobs/1"), company: "기업", position: "개발자" });
function row(overrides: Record<string, unknown> = {}) {
  const result = { id: ID, user_id: OWNER, company: "기업", position: "개발자",
    deadline_date: "2026-12-31", deadline_time: "18:00:00", deadline_status: "scheduled",
    source_url: "https://example.com/jobs/1", source_url_key: "https://example.com/jobs/1",
    estimated_hours: null, priority_score: null, created_at: STAMP, updated_at: STAMP, ...overrides };
  return result;
}
interface Response { data: unknown; error: unknown }
function setup() {
  const responses: Response[] = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const getUser = vi.fn(async () => ({ data: { user: { id: OWNER } }, error: null as unknown }));
  const next = () => {
    if (!responses.length) throw new Error("Unexpected mock database request");
    return responses.shift()!;
  };
  const builder = () => {
    const chain: Record<string, unknown> = {};
    for (const method of ["select", "eq", "order", "range", "insert", "update", "delete", "single", "maybeSingle"]) {
      chain[method] = (...args: unknown[]) => { calls.push({ method, args }); return chain; };
    }
    chain.then = (resolve: (response: Response) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(next).then(resolve, reject);
    return chain;
  };
  const from = vi.fn((...args: unknown[]) => { calls.push({ method: "from", args }); return builder(); });
  const rpc = vi.fn((...args: unknown[]) => { calls.push({ method: "rpc", args }); return Promise.resolve().then(next); });
  const client = { auth: { getUser }, from, rpc } as unknown as SupabaseClient;
  const repo = new SupabaseJobRepository(client, OWNER);
  return { repo, responses, calls, getUser, from, rpc, client };
}
const preparation = (overrides: Record<string, unknown> = {}) => ({ id: ID, updatedAt: STAMP, estimatedHours: 2.5, priorityScore: 80, ...overrides });

describe("Supabase job repository", () => {
  it("maps Postgres time and numeric values while preserving timestamp microseconds", async () => {
    const { repo, responses, calls } = setup();
    responses.push({ data: [row({ estimated_hours: "2.5", priority_score: "0" })], error: null });
    expect(await repo.list()).toEqual([{ id: ID, company: "기업", position: "개발자", deadlineDate: "2026-12-31",
      deadlineTime: "18:00", deadlineStatus: "scheduled", sourceUrl: "https://example.com/jobs/1",
      estimatedHours: 2.5, priorityScore: 0, createdAt: STAMP, updatedAt: STAMP }]);
    expect(calls).toContainEqual({ method: "eq", args: ["user_id", OWNER] });
  });
  it("paginates beyond the default 1,000-row limit without losing jobs", async () => {
    const { repo, responses, calls } = setup();
    const rows = Array.from({ length: 1001 }, (_, index) => row({
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, "0")}`,
      source_url: `https://example.com/jobs/${index}`, source_url_key: `https://example.com/jobs/${index}`,
    }));
    responses.push({ data: rows.slice(0, 1000), error: null }, { data: rows.slice(1000), error: null });
    expect(await repo.list()).toHaveLength(1001);
    expect(calls.filter(call => call.method === "range").map(call => call.args)).toEqual([[0, 999], [1000, 1999]]);
    expect(calls.filter(call => call.method === "eq")).toEqual(Array(2).fill({ method: "eq", args: ["user_id", OWNER] }));
  });
  it("inserts an owner-scoped draft with a separate normalized duplicate key", async () => {
    const { repo, responses, calls } = setup();
    const sourceUrl = "https://example.com/jobs/1/?signature=a%20b&utm_source=test";
    responses.push({ data: row({ deadline_date: null, deadline_time: null, deadline_status: "unknown",
      source_url: sourceUrl, source_url_key: normalizeSourceUrl(sourceUrl) }), error: null });
    expect((await repo.save({ ...draft(), sourceUrl })).sourceUrl).toBe(sourceUrl);
    const payload = calls.find(call => call.method === "insert")!.args[0];
    expect(payload).toEqual({ user_id: OWNER, company: "기업", position: "개발자", deadline_date: null,
      deadline_time: null, deadline_status: "unknown", source_url: sourceUrl, source_url_key: normalizeSourceUrl(sourceUrl) });
  });
  it("keeps a scheduled deadline without inventing a time", async () => {
    const { repo, responses } = setup();
    responses.push({ data: row({ deadline_time: null }), error: null });
    expect(await repo.save({ ...draft(), deadlineStatus: "scheduled", deadlineDate: "2026-12-31" })).toMatchObject({ deadlineTime: null });
  });
  it("clears deadline fields for rolling hiring", async () => {
    const { repo, responses, calls } = setup();
    responses.push({ data: row({ deadline_status: "rolling", deadline_date: null, deadline_time: null }), error: null });
    await repo.save({ ...draft(), deadlineStatus: "rolling", deadlineDate: "2026-12-31", deadlineTime: "18:00" });
    expect(calls.find(call => call.method === "insert")!.args[0]).toMatchObject({ deadline_status: "rolling", deadline_date: null, deadline_time: null });
  });
  it("updates only the owner and id and preserves omitted preparation fields", async () => {
    const { repo, responses, calls } = setup();
    responses.push({ data: row({ company: "수정 기업", estimated_hours: 3, priority_score: 9 }), error: null });
    expect(await repo.save({ ...draft(), company: "수정 기업" }, ID)).toMatchObject({ estimatedHours: 3, priorityScore: 9 });
    expect(calls).toContainEqual({ method: "eq", args: ["user_id", OWNER] });
    expect(calls).toContainEqual({ method: "eq", args: ["id", ID] });
    expect(calls.find(call => call.method === "update")!.args[0]).not.toHaveProperty("estimated_hours");
  });
  it("reports an update of a removed or inaccessible job", async () => {
    const { repo, responses } = setup();
    responses.push({ data: null, error: null });
    await expect(repo.save(draft(), ID)).rejects.toThrow("변경되거나 삭제");
  });
  it("deletes with both id and owner filters", async () => {
    const { repo, responses, calls } = setup();
    responses.push({ data: null, error: null });
    await repo.remove(ID);
    expect(calls).toContainEqual({ method: "delete", args: [] });
    expect(calls).toContainEqual({ method: "eq", args: ["user_id", OWNER] });
    expect(calls).toContainEqual({ method: "eq", args: ["id", ID] });
  });
  it.each(["list", "save", "remove", "savePreparation"] as const)("blocks %s after the signed-in account changes", async method => {
    const { repo, getUser, from, rpc } = setup();
    getUser.mockResolvedValue({ data: { user: { id: OTHER } }, error: null });
    const operation = method === "save" ? repo.save(draft()) : method === "remove" ? repo.remove(ID)
      : method === "savePreparation" ? repo.savePreparation([preparation()]) : repo.list();
    await expect(operation).rejects.toThrow("계정이 변경");
    expect(from).not.toHaveBeenCalled(); expect(rpc).not.toHaveBeenCalled();
  });
  it("reports auth request failures without making a database request", async () => {
    const { repo, getUser, from } = setup();
    getUser.mockRejectedValue(new Error("private-auth-endpoint"));
    await expect(repo.list()).rejects.toThrow("네트워크");
    expect(from).not.toHaveBeenCalled();
  });
  it.each([
    ["23505", "이미 등록"], ["42501", "접근 권한"], ["PGRST205", "테이블"], ["", "네트워크"],
  ])("converts %s to an actionable safe error", async (code, message) => {
    const { repo, responses } = setup();
    responses.push({ data: null, error: { code, message: "private-database-details" } });
    await expect(repo.save(draft())).rejects.toThrow(message);
  });
  it.each([
    { user_id: OTHER }, { estimated_hours: "NaN" }, { priority_score: "9007199254740992" },
    { deadline_time: "18:00:59" }, { source_url_key: "wrong-normalized-key" }, { company: "" },
  ])("rejects malformed or foreign database rows: %j", async invalid => {
    const { repo, responses } = setup(); responses.push({ data: [row(invalid)], error: null });
    await expect(repo.list()).rejects.toThrow("형식");
  });
  it("detects duplicate records in database responses", async () => {
    const { repo, responses } = setup(); responses.push({ data: [row(), row()], error: null });
    await expect(repo.list()).rejects.toThrow("형식");
  });
  it("validates a draft before making auth or database requests", async () => {
    const { repo, getUser, from } = setup();
    await expect(repo.save({ ...draft(), company: "" })).rejects.toThrow("기업명");
    expect(getUser).not.toHaveBeenCalled(); expect(from).not.toHaveBeenCalled();
  });
});

describe("atomic Supabase comparison preparation", () => {
  it("sends one atomic RPC with the original concurrency timestamps", async () => {
    const { repo, responses, rpc, from } = setup();
    responses.push({ data: [row({ estimated_hours: 2.5, priority_score: 80 }), row({ id: ID2,
      source_url: "https://example.com/jobs/2", source_url_key: "https://example.com/jobs/2" })], error: null });
    const saved = await repo.savePreparation([preparation()]);
    expect(rpc).toHaveBeenCalledExactlyOnceWith("route_save_job_preparation", { items: [
      { id: ID, updated_at: STAMP, estimated_hours: 2.5, priority_score: 80 },
    ] });
    expect(saved).toHaveLength(2); expect(saved[0].updatedAt).toBe(STAMP);
    expect(from).not.toHaveBeenCalled();
  });
  it.each([0, -1, NaN, Infinity, 0.001, 1.123])("rejects invalid preparation hours %s before any write", async estimatedHours => {
    const { repo, getUser, rpc } = setup();
    await expect(repo.savePreparation([preparation(), preparation({ id: ID2, estimatedHours })])).rejects.toThrow("준비 시간");
    expect(getUser).not.toHaveBeenCalled(); expect(rpc).not.toHaveBeenCalled();
  });
  it.each([-1, 1.5, Infinity, NaN])("rejects invalid score %s before any write", async priorityScore => {
    const { repo, rpc } = setup();
    await expect(repo.savePreparation([preparation({ priorityScore })])).rejects.toThrow("우선순위");
    expect(rpc).not.toHaveBeenCalled();
  });
  it("rejects duplicate ids before sending a batch", async () => {
    const { repo, rpc } = setup();
    await expect(repo.savePreparation([preparation(), preparation()])).rejects.toThrow("중복");
    expect(rpc).not.toHaveBeenCalled();
  });
  it("rejects invalid concurrency timestamps", async () => {
    const { repo, rpc } = setup();
    await expect(repo.savePreparation([preparation({ updatedAt: "outdated" })])).rejects.toThrow("변경");
    expect(rpc).not.toHaveBeenCalled();
  });
  it("reports an atomic stale-batch failure", async () => {
    const { repo, responses } = setup();
    responses.push({ data: null, error: { code: "P0001", message: "ROUTE_STALE_JOB" } });
    await expect(repo.savePreparation([preparation()])).rejects.toThrow("변경");
  });
  it("explains how to install the missing preparation RPC", async () => {
    const { repo, responses } = setup();
    responses.push({ data: null, error: { code: "PGRST202", message: "function not found" } });
    await expect(repo.savePreparation([preparation()])).rejects.toThrow("추가 SQL");
  });
  it("reads existing jobs without invoking the RPC for an empty batch", async () => {
    const { repo, responses, rpc } = setup(); responses.push({ data: [], error: null });
    expect(await repo.savePreparation([])).toEqual([]); expect(rpc).not.toHaveBeenCalled();
  });
});