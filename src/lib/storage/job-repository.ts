import type { Job, JobDraft } from "../model";
import { isStoredJob, validateDraft, validatePreparation } from "../validation";
import { normalizeSourceUrl } from "../url";
export interface JobRepository {
  list(): Promise<Job[]>;
  save(draft: JobDraft, id?: string): Promise<Job>;
  savePreparation(inputs: PreparationInput[]): Promise<Job[]>;
  remove(id: string): Promise<void>;
}
export interface PreparationInput { id: string; estimatedHours: number; priorityScore: number; updatedAt: string }
export interface StorageDriver { getItem(key: string): string | null; setItem(key: string, value: string): void }
export const STORAGE_KEY = "deadline-note:jobs:v1";
// Replace this adapter with a Supabase implementation while retaining the interface.
export class LocalJobRepository implements JobRepository {
  constructor(private readonly storage: StorageDriver) {}
  async list(): Promise<Job[]> {
    let raw: string | null;
    try { raw = this.storage.getItem(STORAGE_KEY); } catch { throw new Error("브라우저 저장소에 접근할 수 없습니다. 저장소 권한을 확인해 주세요."); }
    if (!raw) return [];
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error("저장 데이터를 읽을 수 없습니다. 기존 데이터는 덮어쓰지 않았습니다."); }
    if (!value || typeof value !== "object" || !("version" in value) || value.version !== 1 || !("jobs" in value) || !Array.isArray(value.jobs) || !value.jobs.every(isStoredJob)) {
      throw new Error("저장 데이터 형식이 올바르지 않습니다. 기존 데이터는 보존됩니다.");
    }
    const ids = new Set<string>();
    const urls = new Set<string>();
    for (const job of value.jobs) {
      const key = normalizeSourceUrl(job.sourceUrl);
      if (ids.has(job.id) || urls.has(key)) throw new Error("저장 데이터에 중복된 공고가 있습니다. 원본 데이터를 확인해 주세요.");
      ids.add(job.id); urls.add(key);
    }
    return value.jobs;
  }
  private write(jobs: Job[]): void {
    try { this.storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, jobs })); }
    catch { throw new Error("저장 공간이 부족하거나 저장이 차단되었습니다. 브라우저 설정을 확인해 주세요."); }
  }
  async save(input: JobDraft, id?: string): Promise<Job> {
    const draft = validateDraft(input);
    const jobs = await this.list();
    if (id && !jobs.some(j => j.id === id)) throw new Error("공고가 다른 탭에서 삭제되었습니다. 목록을 새로 확인해 주세요.");
    if (jobs.some(j => j.id !== id && normalizeSourceUrl(j.sourceUrl) === normalizeSourceUrl(draft.sourceUrl))) throw new Error("이미 등록된 공고 URL입니다. 기존 공고를 수정해 주세요.");
    const old = jobs.find(j => j.id === id);
    const now = new Date().toISOString();
    const job: Job = { ...old, ...draft, id: old?.id ?? crypto.randomUUID(), createdAt: old?.createdAt ?? now, updatedAt: now };
    this.write(old ? jobs.map(j => j.id === id ? job : j) : [...jobs, job]);
    return job;
  }
  async savePreparation(inputs: PreparationInput[]): Promise<Job[]> {
    const jobs = await this.list();
    const seen = new Set<string>();
    for (const input of inputs) {
      if (seen.has(input.id)) throw new Error("비교 대상이 중복되었습니다.");
      seen.add(input.id);
      const current = jobs.find(job => job.id === input.id);
      if (!current || current.updatedAt !== input.updatedAt) throw new Error("공고가 다른 화면에서 변경되었습니다. 새로 확인한 뒤 비교해 주세요.");
      validatePreparation(input);
      if (input.estimatedHours == null || input.priorityScore == null) throw new Error("준비 시간과 점수를 모두 입력해 주세요.");
    }
    const now = new Date().toISOString();
    const updated = jobs.map(job => {
      const input = inputs.find(item => item.id === job.id);
      if (!input || (input.estimatedHours === job.estimatedHours && input.priorityScore === job.priorityScore)) return job;
      return { ...job, estimatedHours: input.estimatedHours, priorityScore: input.priorityScore, updatedAt: now };
    });
    this.write(updated);
    return updated;
  }
  async remove(id: string): Promise<void> { this.write((await this.list()).filter(j => j.id !== id)); }
}
