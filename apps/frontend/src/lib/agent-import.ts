import type { Job, JobDraft } from "./model";
import { LocalJobRepository, type StorageDriver } from "./storage/job-repository";
import { normalizeSourceUrl } from "./url";
import { validateDraft } from "./validation";

export const AGENT_LINKS_KEY = "route:agent-proposal-links:v1";
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

export interface ApprovedAgentProposal {
  proposalId: string;
  status: string;
  action: string;
  sourceStatus: string | null;
  verificationStatus: string | null;
  eligible: boolean;
  draft: JobDraft | null;
}

interface ProposalLink {
  proposalId: string;
  jobId: string;
  sourceUrl: string;
  action: "recommend" | "update";
  linkedAt: string;
}

export interface AgentImportResult {
  job: Job;
  operation: "created" | "updated" | "linked_existing" | "already_linked";
  relationSaved: boolean;
}

function readLinks(storage: StorageDriver): ProposalLink[] {
  let raw: string | null;
  try { raw = storage.getItem(AGENT_LINKS_KEY); }
  catch { throw new Error("Agent 연결 기록을 읽지 못했습니다. 기존 데이터는 변경하지 않았습니다."); }
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || !value.every(item => item && typeof item === "object"
      && "proposalId" in item && typeof item.proposalId === "string" && uuidPattern.test(item.proposalId)
      && "jobId" in item && typeof item.jobId === "string" && item.jobId.length > 0
      && "sourceUrl" in item && typeof item.sourceUrl === "string"
      && "action" in item && (item.action === "recommend" || item.action === "update")
      && "linkedAt" in item && typeof item.linkedAt === "string" && !Number.isNaN(Date.parse(item.linkedAt)))) {
      throw new Error();
    }
    if (new Set(value.map(item => item.proposalId)).size !== value.length) throw new Error();
    return value as ProposalLink[];
  } catch {
    throw new Error("Agent 연결 기록 형식이 손상되어 가져오기를 중지했습니다. 기존 데이터는 보존됩니다.");
  }
}

function sameDraft(left: JobDraft, right: JobDraft): boolean {
  return left.company === right.company && left.position === right.position
    && left.deadlineDate === right.deadlineDate && left.deadlineTime === right.deadlineTime
    && left.deadlineStatus === right.deadlineStatus
    && normalizeSourceUrl(left.sourceUrl) === normalizeSourceUrl(right.sourceUrl);
}

export async function readLinkedAgentProposalIds(storage: StorageDriver = window.localStorage): Promise<string[]> {
  const links = readLinks(storage);
  if (!links.length) return [];
  const jobs = await new LocalJobRepository(storage).list();
  const sourceByJob = new Map(jobs.map(job => [job.id, normalizeSourceUrl(job.sourceUrl)]));
  return links.filter(link => sourceByJob.get(link.jobId) === link.sourceUrl).map(link => link.proposalId);
}

function writeLink(storage: StorageDriver, links: ProposalLink[], next: ProposalLink): boolean {
  const updated = [...links.filter(item => item.proposalId !== next.proposalId), next];
  try { storage.setItem(AGENT_LINKS_KEY, JSON.stringify(updated)); return true; }
  catch { return false; }
}

export async function importApprovedAgentProposal(
  proposal: ApprovedAgentProposal,
  storage: StorageDriver = window.localStorage,
): Promise<AgentImportResult> {
  if (!uuidPattern.test(proposal.proposalId)) throw new Error("Agent 제안 ID를 확인할 수 없습니다.");
  if (proposal.status !== "completed") throw new Error("Agent 승인 완료 후 가져올 수 있습니다.");
  if (!(["recommend", "update"] as const).includes(proposal.action as "recommend" | "update")) {
    throw new Error("추천 또는 변경 제안만 ROUTE에 가져올 수 있습니다.");
  }
  if (proposal.sourceStatus !== "confirmed" || proposal.verificationStatus !== "verified" || !proposal.eligible) {
    throw new Error("공식 출처와 공고 검증, 지원 자격이 모두 확인된 제안만 가져올 수 있습니다.");
  }
  if (!proposal.draft) throw new Error("가져올 공고 초안이 없습니다.");
  const draft = validateDraft(proposal.draft);
  const sourceUrl = normalizeSourceUrl(draft.sourceUrl);
  const links = readLinks(storage);
  const repository = new LocalJobRepository(storage);
  const jobs = await repository.list();
  const previous = links.find(item => item.proposalId === proposal.proposalId);
  if (previous) {
    const job = jobs.find(item => item.id === previous.jobId);
    if (!job || normalizeSourceUrl(job.sourceUrl) !== sourceUrl || previous.sourceUrl !== sourceUrl) {
      throw new Error("이 Agent 제안의 ROUTE 연결 대상이 바뀌었습니다. 기존 공고를 확인해 주세요.");
    }
    return { job, operation: "already_linked", relationSaved: true };
  }

  const existing = jobs.find(item => normalizeSourceUrl(item.sourceUrl) === sourceUrl);
  let job: Job;
  let operation: AgentImportResult["operation"];
  if (!existing) {
    job = await repository.save(draft);
    operation = "created";
  } else if (proposal.action === "update") {
    if (existing.company !== draft.company || existing.position !== draft.position) {
      throw new Error("같은 URL의 기업명 또는 직무가 다릅니다. ROUTE 공고를 직접 확인해 주세요.");
    }
    job = sameDraft(existing, draft) ? existing : await repository.save(draft, existing.id);
    operation = sameDraft(existing, draft) ? "linked_existing" : "updated";
  } else {
    if (!sameDraft(existing, draft)) {
      throw new Error("같은 URL의 공고가 이미 있으며 내용이 다릅니다. 기존 공고를 확인해 주세요.");
    }
    job = existing;
    operation = "linked_existing";
  }

  const relationSaved = writeLink(storage, links, {
    proposalId: proposal.proposalId,
    jobId: job.id,
    sourceUrl,
    action: proposal.action as "recommend" | "update",
    linkedAt: new Date().toISOString(),
  });
  return { job, operation, relationSaved };
}

