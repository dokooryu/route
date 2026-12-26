import type { SupabaseClient } from "@supabase/supabase-js";
import type { Job, JobDraft } from "../model";
import { normalizeSourceUrl } from "../url";
import { isStoredJob, validateDraft, validatePreparation } from "../validation";
import type { JobRepository, PreparationInput } from "./job-repository";

const COLUMNS = "id,user_id,company,position,deadline_date,deadline_time,deadline_status,source_url,source_url_key,estimated_hours,priority_score,created_at,updated_at";
const PAGE_SIZE = 1000;
const MAX_PREPARATION_BATCH = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const stale = () => new Error("공고가 다른 화면에서 변경되거나 삭제되었습니다. 목록을 새로 확인해 주세요.");
const malformed = () => new Error("저장된 공고 정보의 형식을 확인하지 못했습니다. 목록을 새로 확인해 주세요.");
function failure(error: unknown): Error {
  const code = object(error) && typeof error.code === "string" ? error.code : "";
  const message = object(error) && typeof error.message === "string" ? error.message : "";
  if (code === "23505") return new Error("이미 등록된 공고 URL입니다. 기존 공고를 수정해 주세요.");
  if (code === "P0001" && message === "ROUTE_STALE_JOB") return stale();
  if (code === "P0001" && message === "ROUTE_DUPLICATE_JOB") return new Error("비교 대상이 중복되었습니다.");
  if ((code === "P0001" && message === "ROUTE_INVALID_PREPARATION") || code.startsWith("22")) return new Error("준비 시간과 우선순위 입력값을 확인해 주세요.");
  if (["PGRST202", "42883"].includes(code)) return new Error("준비 시간 저장을 위한 추가 SQL을 Supabase SQL Editor에서 실행해 주세요.");
  if (["42P01", "PGRST205"].includes(code)) return new Error("공고 테이블이 준비되지 않았습니다. Supabase 테이블 생성 SQL을 확인해 주세요.");
  if (["42501", "PGRST301", "PGRST302"].includes(code) || (object(error) && [401, 403].includes(Number(error.status)))) {
    return new Error("로그인 상태와 내 공고 접근 권한을 확인한 뒤 다시 시도해 주세요.");
  }
  return new Error("Supabase 요청을 완료하지 못했습니다. 네트워크와 로그인 상태를 확인한 뒤 다시 시도해 주세요.");
}
async function request(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<unknown> {
  let response: { data: unknown; error: unknown };
  try { response = await query; } catch (error) { throw failure(error); }
  if (response.error) throw failure(response.error);
  return response.data;
}
function nullableNumber(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw malformed();
  const number = Number(value);
  if (!Number.isFinite(number)) throw malformed();
  return number;
}

/** Per-user browser adapter. Database RLS remains the authority for every request. */
export class SupabaseJobRepository implements JobRepository {
  constructor(private readonly client: SupabaseClient, private readonly userId: string) {
    if (!UUID.test(userId)) throw new Error("로그인 사용자 정보를 확인해 주세요.");
  }
  private async assertUser(): Promise<void> {
    let response;
    try { response = await this.client.auth.getUser(); } catch (error) { throw failure(error); }
    if (response.error) throw failure(response.error);
    if (response.data.user?.id !== this.userId) throw new Error("로그인 계정이 변경되었습니다. 목록을 새로 확인해 주세요.");
  }
  private decode(value: unknown): Job {
    if (!object(value) || value.user_id !== this.userId) throw malformed();
    let time: string | null = null;
    if (value.deadline_time !== null) {
      if (typeof value.deadline_time !== "string") throw malformed();
      const match = value.deadline_time.match(/^(\d{2}:\d{2})(?::00(?:\.0+)?)?$/);
      if (!match) throw malformed();
      time = match[1];
    }
    const candidate: unknown = {
      id: value.id, company: value.company, position: value.position,
      deadlineDate: value.deadline_date, deadlineTime: time, deadlineStatus: value.deadline_status,
      sourceUrl: value.source_url, estimatedHours: nullableNumber(value.estimated_hours),
      priorityScore: nullableNumber(value.priority_score), createdAt: value.created_at,
      // Preserve Postgres microseconds: this exact value is used for optimistic concurrency.
      updatedAt: value.updated_at,
    };
    if (!isStoredJob(candidate) || !UUID.test(candidate.id)
      || value.source_url_key !== normalizeSourceUrl(candidate.sourceUrl)) throw malformed();
    return candidate;
  }
  private decodeMany(value: unknown): Job[] {
    if (!Array.isArray(value)) throw malformed();
    const jobs = value.map(row => this.decode(row));
    if (new Set(jobs.map(job => job.id)).size !== jobs.length
      || new Set(jobs.map(job => normalizeSourceUrl(job.sourceUrl))).size !== jobs.length) throw malformed();
    return jobs;
  }
  async list(): Promise<Job[]> {
    await this.assertUser();
    const rows: unknown[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await request(this.client.from("jobs").select(COLUMNS).eq("user_id", this.userId)
        .order("created_at", { ascending: true }).order("id", { ascending: true }).range(offset, offset + PAGE_SIZE - 1));
      if (!Array.isArray(page)) throw malformed();
      rows.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
    return this.decodeMany(rows);
  }
  async save(input: JobDraft, id?: string): Promise<Job> {
    const draft = validateDraft(input);
    if (id !== undefined && !UUID.test(id)) throw stale();
    await this.assertUser();
    const payload = {
      user_id: this.userId, company: draft.company, position: draft.position,
      deadline_date: draft.deadlineDate, deadline_time: draft.deadlineTime,
      deadline_status: draft.deadlineStatus, source_url: draft.sourceUrl,
      source_url_key: normalizeSourceUrl(draft.sourceUrl),
      ...(draft.estimatedHours !== undefined ? { estimated_hours: draft.estimatedHours } : {}),
      ...(draft.priorityScore !== undefined ? { priority_score: draft.priorityScore } : {}),
    };
    const row = id
      ? await request(this.client.from("jobs").update(payload).eq("user_id", this.userId).eq("id", id).select(COLUMNS).maybeSingle())
      : await request(this.client.from("jobs").insert(payload).select(COLUMNS).single());
    if (row === null && id) throw stale();
    return this.decode(row);
  }
  async savePreparation(inputs: PreparationInput[]): Promise<Job[]> {
    if (!Array.isArray(inputs) || inputs.length > MAX_PREPARATION_BATCH) throw new Error("한 번에 비교할 공고 수를 줄여 주세요.");
    if (!inputs.length) return this.list();
    const ids = new Set<string>();
    for (const input of inputs) {
      if (!input || !UUID.test(input.id) || typeof input.updatedAt !== "string" || Number.isNaN(Date.parse(input.updatedAt))) throw stale();
      if (ids.has(input.id)) throw new Error("비교 대상이 중복되었습니다.");
      ids.add(input.id);
      validatePreparation(input);
      if (input.estimatedHours == null || input.priorityScore == null) throw new Error("준비 시간과 점수를 모두 입력해 주세요.");
    }
    await this.assertUser();
    const rows = await request(this.client.rpc("route_save_job_preparation", {
      items: inputs.map(input => ({ id: input.id, updated_at: input.updatedAt,
        estimated_hours: input.estimatedHours, priority_score: input.priorityScore })),
    }));
    return this.decodeMany(rows);
  }
  async remove(id: string): Promise<void> {
    if (!UUID.test(id)) throw stale();
    await this.assertUser();
    await request(this.client.from("jobs").delete().eq("user_id", this.userId).eq("id", id));
  }
}