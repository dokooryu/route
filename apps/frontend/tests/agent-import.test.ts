import { describe, expect, it } from "vitest";
import { AGENT_LINKS_KEY, importApprovedAgentProposal, type ApprovedAgentProposal } from "@/lib/agent-import";
import { LocalJobRepository, type StorageDriver } from "@/lib/storage/job-repository";

class MemoryStorage implements StorageDriver {
  data = new Map<string, string>();
  failKey?: string;
  getItem(key: string) { return this.data.get(key) ?? null; }
  setItem(key: string, value: string) {
    if (key === this.failKey) throw new Error("storage unavailable");
    this.data.set(key, value);
  }
}

function proposal(overrides: Partial<ApprovedAgentProposal> = {}): ApprovedAgentProposal {
  return {
    proposalId: "018f3e2a-11aa-7b22-8c33-445566778899",
    status: "completed",
    action: "recommend",
    sourceStatus: "confirmed",
    verificationStatus: "verified",
    eligible: true,
    draft: { company: "Example Corp", position: "Backend Engineer", deadlineDate: "2099-03-31",
      deadlineTime: "18:00", deadlineStatus: "scheduled", sourceUrl: "https://jobs.example.test/role/42" },
    ...overrides,
  };
}

describe("approved Agent proposal import into ROUTE local jobs", () => {
  it.each([
    { sourceStatus: "fixture", reason: "fixture source" },
    { sourceStatus: "unverified", reason: "unverified source" },
    { sourceStatus: "confirmed", verificationStatus: "uncertain", reason: "unverified posting" },
    { sourceStatus: "confirmed", eligible: false, reason: "ineligible role" },
    { sourceStatus: "confirmed", status: "pending", reason: "pending Agent approval" },
    { sourceStatus: "confirmed", action: "hold", reason: "hold decision" },
  ])("blocks $reason before changing ROUTE data", async ({ reason, ...overrides }) => {
    const storage = new MemoryStorage();
    await expect(importApprovedAgentProposal(proposal(overrides), storage)).rejects.toThrow();
    expect(storage.data.size).toBe(0);
  });

  it("saves through LocalJobRepository and records proposal-to-job IDs", async () => {
    const storage = new MemoryStorage();
    const imported = await importApprovedAgentProposal(proposal(), storage);
    expect(imported.operation).toBe("created");
    expect(imported.relationSaved).toBe(true);
    const jobs = JSON.parse(storage.getItem("deadline-note:jobs:v1") ?? "{}").jobs;
    expect(jobs).toHaveLength(1);
    const links = JSON.parse(storage.getItem(AGENT_LINKS_KEY) ?? "[]");
    expect(links).toMatchObject([{ proposalId: proposal().proposalId, jobId: jobs[0].id }]);
    expect(jobs[0]).toMatchObject({ company: "Example Corp", position: "Backend Engineer", deadlineDate: "2099-03-31" });
  });

  it("is idempotent for the same proposal and deduplicates an identical URL", async () => {
    const storage = new MemoryStorage();
    const first = await importApprovedAgentProposal(proposal(), storage);
    const retry = await importApprovedAgentProposal(proposal(), storage);
    const secondProposal = await importApprovedAgentProposal(proposal({
      proposalId: "118f3e2a-11aa-7b22-8c33-445566778899",
    }), storage);
    const jobs = JSON.parse(storage.getItem("deadline-note:jobs:v1") ?? "{}").jobs;
    expect(retry).toMatchObject({ operation: "already_linked", job: { id: first.job.id } });
    expect(secondProposal).toMatchObject({ operation: "linked_existing", job: { id: first.job.id } });
    expect(jobs).toHaveLength(1);
  });

  it("applies an explicitly approved update to the same ROUTE job ID", async () => {
    const storage = new MemoryStorage();
    const first = await importApprovedAgentProposal(proposal(), storage);
    const changed = await importApprovedAgentProposal(proposal({
      proposalId: "218f3e2a-11aa-7b22-8c33-445566778899",
      action: "update",
      draft: { ...proposal().draft!, deadlineDate: "2099-04-07" },
    }), storage);
    const jobs = JSON.parse(storage.getItem("deadline-note:jobs:v1") ?? "{}").jobs;
    expect(changed).toMatchObject({ operation: "updated", job: { id: first.job.id, deadlineDate: "2099-04-07" } });
    expect(jobs).toHaveLength(1);
  });

  it("preserves unrelated ROUTE jobs and refuses conflicting same-URL recommendations", async () => {
    const storage = new MemoryStorage();
    const repository = new LocalJobRepository(storage);
    const existing = await repository.save({ company: "Other Corp", position: "QA Engineer", deadlineDate: "2099-05-01",
      deadlineTime: null, deadlineStatus: "scheduled", sourceUrl: "https://jobs.example.test/other" });
    const imported = await importApprovedAgentProposal(proposal(), storage);
    await expect(importApprovedAgentProposal(proposal({
      proposalId: "318f3e2a-11aa-7b22-8c33-445566778899",
      draft: { ...proposal().draft!, company: "Conflicting Corp" },
    }), storage)).rejects.toThrow("같은 URL");
    const jobs = await repository.list();
    expect(jobs).toHaveLength(2);
    expect(jobs.find(job => job.id === existing.id)).toEqual(existing);
    expect(jobs.find(job => job.id === imported.job.id)?.company).toBe("Example Corp");
  });

  it("preserves existing jobs if the relation map is corrupt and reports relation-write failure", async () => {
    const storage = new MemoryStorage();
    storage.data.set(AGENT_LINKS_KEY, "not-json");
    await expect(importApprovedAgentProposal(proposal(), storage)).rejects.toThrow("손상");
    expect(storage.data.has("deadline-note:jobs:v1")).toBe(false);

    storage.data.delete(AGENT_LINKS_KEY);
    storage.failKey = AGENT_LINKS_KEY;
    const saved = await importApprovedAgentProposal(proposal(), storage);
    expect(saved.operation).toBe("created");
    expect(saved.relationSaved).toBe(false);
    expect(JSON.parse(storage.getItem("deadline-note:jobs:v1") ?? "{}").jobs).toHaveLength(1);
  });
});
