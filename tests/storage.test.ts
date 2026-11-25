import { describe, expect, it } from "vitest";
import { LocalJobRepository, STORAGE_KEY, type StorageDriver } from "@/lib/storage/job-repository";
import { emptyDraft } from "@/lib/model";
import { normalizeSourceUrl, validatedSourceUrl } from "@/lib/url";
function setup() {
  const data = new Map<string, string>();
  const storage: StorageDriver = { getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); } };
  return { data, storage, repo: new LocalJobRepository(storage) };
}
const draft = () => ({ ...emptyDraft("https://careers.example.com/jobs/1"), company: "기업", position: "개발자" });
describe("local repository", () => {
  it("creates, reads, updates and deletes a persisted job", async () => {
    const { repo, storage } = setup();
    const saved = await repo.save(draft());
    expect(await new LocalJobRepository(storage).list()).toEqual([saved]);
    const edited = await repo.save({ ...draft(), company: "다른 기업" }, saved.id);
    expect(edited.createdAt).toBe(saved.createdAt);
    expect((await repo.list())[0].company).toBe("다른 기업");
    await repo.remove(saved.id); expect(await repo.list()).toEqual([]);
  });
  it("blocks duplicate URLs including fragments, trackers, query order and trailing slash", async () => {
    const { repo } = setup();
    await repo.save({ ...draft(), sourceUrl: "https://EXAMPLE.com/jobs/1/?b=2&a=1&utm_source=test#section" });
    await expect(repo.save({ ...draft(), sourceUrl: "https://example.com/jobs/1?a=1&b=2" })).rejects.toThrow("이미 등록");
  });
  it("keeps significant job identifiers distinct", async () => {
    const { repo } = setup(); await repo.save({ ...draft(), sourceUrl: "https://example.com/job?id=1" });
    await repo.save({ ...draft(), sourceUrl: "https://example.com/job?id=2" }); expect(await repo.list()).toHaveLength(2);
  });
  it("preserves the original source path and signed query", async () => {
    const { repo } = setup(); const url = "https://example.com/jobs/?signature=a%20b&token=123";
    expect((await repo.save({ ...draft(), sourceUrl: url })).sourceUrl).toBe(url);
  });
  it("preserves null time when only date is specified", async () => {
    const { repo } = setup(); expect(await repo.save({ ...draft(), deadlineStatus: "scheduled", deadlineDate: "2026-11-30" })).toMatchObject({ deadlineTime: null });
  });
  it("clears dates for rolling and unknown jobs", async () => {
    const { repo } = setup(); expect(await repo.save({ ...draft(), deadlineStatus: "rolling", deadlineDate: "2026-11-30", deadlineTime: "18:00" })).toMatchObject({ deadlineDate: null, deadlineTime: null });
  });
  it("does not overwrite corrupt data", async () => {
    const { repo, data } = setup(); data.set(STORAGE_KEY, "broken");
    await expect(repo.save(draft())).rejects.toThrow("읽을");
    await expect(repo.list()).rejects.toThrow("읽을");
    expect(data.get(STORAGE_KEY)).toBe("broken");
  });
  it("rejects invalid deadlines", async () => {
    const { repo } = setup(); await expect(repo.save({ ...draft(), deadlineStatus: "scheduled", deadlineDate: "2026-02-30" })).rejects.toThrow("마감일");
  });
  it("reports quota errors", async () => {
    const repo = new LocalJobRepository({ getItem: () => null, setItem: () => { throw new Error("quota"); } });
    await expect(repo.save(draft())).rejects.toThrow("저장 공간");
  });
  it("retains future optional extension fields when editing", async () => {
    const { repo, data } = setup(); const job = await repo.save(draft());
    data.set(STORAGE_KEY, JSON.stringify({ version: 1, jobs: [{ ...job, estimatedHours: 4, priorityScore: 10 }] }));
    expect(await repo.save(draft(), job.id)).toMatchObject({ estimatedHours: 4, priorityScore: 10 });
  });
});
describe("source URLs", () => {
  it.each(["javascript:alert(1)", "file:///etc/passwd", "https://user:password@example.com", "not a url"])("rejects %s", value => expect(() => validatedSourceUrl(value)).toThrow());
  it("keeps raw request URLs separate from duplicate keys", () => {
    const source = "https://example.com/jobs/?b=two%20words&a=1";
    expect(validatedSourceUrl(source)).toBe(source);
    expect(normalizeSourceUrl(source)).toBe("https://example.com/jobs?a=1&b=two+words");
  });
});

describe("comparison preparation persistence", () => {
  it("keeps old records compatible and persists optional inputs across repository instances", async () => {
    const { repo, storage } = setup();
    const old = await repo.save(draft());
    expect(old.estimatedHours).toBeUndefined();
    const saved = await repo.save({ ...old, estimatedHours: 3.5, priorityScore: 80 }, old.id);
    expect((await new LocalJobRepository(storage).list())[0]).toMatchObject({ estimatedHours: 3.5, priorityScore: 80 });
    expect(await repo.save({ ...saved, estimatedHours: null, priorityScore: null }, saved.id)).toMatchObject({ estimatedHours: null, priorityScore: null });
  });
  it("saves comparison inputs atomically and preserves job metadata", async () => {
    const { repo } = setup();
    const first = await repo.save(draft());
    const second = await repo.save({ ...draft(), sourceUrl: "https://example.com/jobs/2" });
    const result = await repo.savePreparation([
      { id: first.id, updatedAt: first.updatedAt, estimatedHours: 2.5, priorityScore: 0 },
      { id: second.id, updatedAt: second.updatedAt, estimatedHours: 4, priorityScore: 9 },
    ]);
    expect(result[0]).toMatchObject({ company: first.company, sourceUrl: first.sourceUrl, createdAt: first.createdAt, estimatedHours: 2.5, priorityScore: 0 });
    expect(result[1]).toMatchObject({ estimatedHours: 4, priorityScore: 9 });
  });
  it("does not partially save when another selected job is invalid or outdated", async () => {
    const { repo, data } = setup();
    const first = await repo.save(draft());
    const second = await repo.save({ ...draft(), sourceUrl: "https://example.com/jobs/2" });
    const original = data.get(STORAGE_KEY);
    const inputs = [{ id: first.id, updatedAt: first.updatedAt, estimatedHours: 2, priorityScore: 8 },
      { id: second.id, updatedAt: second.updatedAt, estimatedHours: -1, priorityScore: 7 }];
    await expect(repo.savePreparation(inputs)).rejects.toThrow("준비 시간");
    expect(data.get(STORAGE_KEY)).toBe(original);
    await expect(repo.savePreparation([{ ...inputs[0], updatedAt: "outdated" }])).rejects.toThrow("변경");
    expect(data.get(STORAGE_KEY)).toBe(original);
  });
  it.each([0, -1, NaN, Infinity, 1e-12, 0.001, 1.123])("rejects invalid or sub-minute preparation hours: %s", async hours => {
    const { repo } = setup();
    await expect(repo.save({ ...draft(), estimatedHours: hours })).rejects.toThrow("준비 시간");
  });
  it.each([-1, 0.5, NaN, Infinity])("rejects invalid priority scores: %s", async score => {
    const { repo } = setup();
    await expect(repo.save({ ...draft(), priorityScore: score })).rejects.toThrow("우선순위");
  });
});