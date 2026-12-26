"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Menu } from "lucide-react";
import { AgentSearch } from "@/components/agent-search";
import { AgentWorkspace, type StoredPosting } from "@/components/agent-workspace";
import { Sidebar, type AgentSection } from "@/components/sidebar";
import { seoulToday } from "@/lib/dates";
import type { Job, JobDraft } from "@/lib/model";
import { importApprovedAgentProposal, readLinkedAgentProposalIds } from "@/lib/agent-import";
import { careerRoutes } from "@/lib/career-routes";

type Evidence = { document_id: string; quote: string };
type Claim = { text: string; evidence: Evidence[] };
type Requirement = Claim & { requirement_id: string; category: string };
type ProfileReference = { field: string; index: number | null };
type DemoProfile = Record<string, string | string[] | null>;
type Deadline = { status: string; date: string | null; time: string | null; timezone: string | null; evidence: Evidence[] };
type Role = Claim & { role_id: string; required: Requirement[]; preferred: Requirement[]; unrestricted_evidence: Evidence | null };
type Run = {
  company: string;
  position: string;
  previous_deadline: Deadline | null;
  condition_changes: string[];
  assessment: {
    run_id: string;
    event: { event_type: string; job_id: string };
    decision: { action: string; reason: string; reason_code: string };
    source_status: "confirmed" | "unverified" | "fixture" | null;
    source_reason: string | null;
    verification: null | { status: string; common_required: Requirement[]; common_preferred: Requirement[]; roles: Role[]; deadline: Deadline;
      conflicts: { field: string; sources: Evidence[]; resolution: Claim | null }[]; uncertainties: string[] };
    personalization: null | { roles: { role_id: string; eligibility: string; qualifications: { requirement_id: string; status: string; reason: string; profile_references: ProfileReference[] }[];
      capability_fit: { reason: string }; preference_fit: { reason: string }; career_value: { reason: string } }[] };
    sources: { document_id: string; kind: string; title: string | null; url: string | null }[];
    error: { message: string } | null;
    elapsed_ms: number;
    tool_calls: string[];
    retries: string[];
  };
};
type Approval = { run_id: string; status: string; reason: string | null; draft: JobDraft | null; calendar_job_id: string | null };
type View = { runs: Run[]; approvals: Approval[]; jobs: Job[]; step: number; total: number; playing: boolean; mode: string; postings: StoredPosting[]; profile_reassessment: boolean };
type ReviewFilter = "all" | "new" | "changes" | "needs" | "done";
export type AgentPageSection = AgentSection;

const actionLabels: Record<string, string> = { recommend: "추천", update: "변경 제안", silence: "침묵", hold: "보류" };
const statusLabels: Record<string, string> = { pending: "승인 대기", approved: "승인", rejected: "거절", completed: "실행 완료", failed: "실행 실패" };
const eventLabels: Record<string, string> = { job_discovered: "공고 발견", job_updated: "공고 변경", profile_updated: "프로필 변경" };
const eligibilityLabels: Record<string, string> = { eligible: "지원 자격 충족", ineligible: "지원 자격 미충족", unknown: "지원 자격 확인 필요" };
const profileFieldLabels: Record<string, string> = {
  education: "최종 학력", expected_graduation: "졸업 예정 월", expected_graduation_date: "졸업 예정일",
  graduation_status: "졸업 상태", major: "전공", experience: "경험", skills: "보유 기술",
  preferred_roles: "희망 직무", preferred_career_levels: "희망 경력 단계", preferred_work_conditions: "근무 조건",
  preferred_employment_types: "희망 고용 형태", career_goals: "커리어 목표", preferred_regions: "희망 지역",
  application_constraints: "지원 제한 조건",
};

function profileEvidence(reference: ProfileReference, profile: DemoProfile | undefined) {
  const raw = profile?.[reference.field];
  const value = Array.isArray(raw) ? reference.index === null ? raw.join(", ") : raw[reference.index]
    : typeof raw === "string" ? raw : "";
  return `${profileFieldLabels[reference.field] ?? "프로필 항목"} · ${value || "입력 내용 없음"}`;
}

function deadlineText(value: Deadline | null) {
  return value?.date ? [value.date, value.time, value.timezone].filter(Boolean).join(" ")
    : value?.status === "rolling" ? "상시채용" : value?.status === "closed" ? "모집 종료" : "마감 미확인";
}
function Quotes({ claims }: { claims: Claim[] }) {
  if (!claims.length) return null;
  return <ul className="agent-evidence">{claims.map((claim, index) => <li key={index}>
    {claim.text && <strong>{claim.text}</strong>}
    {claim.evidence.map((e, i) => <blockquote key={i}>{e.quote}<cite>{e.document_id}</cite></blockquote>)}
  </li>)}</ul>;
}

const sectionTitles: Record<AgentSection, string> = {
  review: "검토 목록", search: "채용 기회 탐색", profile: "내 프로필", runs: "에이전트 실행 기록",
};

export function AgentDemo({ localImportEnabled, section }: { localImportEnabled: boolean; section: AgentSection }) {
  const [data, setData] = useState<View>();
  const [profile, setProfile] = useState<DemoProfile>();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingAction, setPendingAction] = useState<{ action: string; runId?: string }>();
  const [importingId, setImportingId] = useState<string>();
  const [importMessages, setImportMessages] = useState<Record<string, string>>({});
  const [importResults, setImportResults] = useState<Record<string, { relationSaved: boolean }>>({});
  const [linkedProposalIds, setLinkedProposalIds] = useState<string[]>([]);
  const busy = !!pendingAction || !!importingId;
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>("all");
  const [selectedReviewId, setSelectedReviewId] = useState("");
  const handledReviewHash = useRef("");
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const today = seoulToday();

  useEffect(() => {
    if (section !== "review" || !localImportEnabled) return;
    let active = true;
    void readLinkedAgentProposalIds().then(ids => {
      if (active) setLinkedProposalIds(ids);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [section, localImportEnabled]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/agent-demo", { signal, cache: "no-store" });
      if (!response.ok) throw new Error("채용 기회 정보를 불러오지 못했습니다.");
      const view = await response.json() as View;
      setData(view);
      setError("");
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof Error ? cause.message : "상태를 읽지 못했습니다.");
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    async function poll() {
      await load(controller.signal);
      if (!controller.signal.aborted) timeout = setTimeout(() => void poll(), 1400);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timeout); };
  }, [load]);
  useEffect(() => {
    if (section !== "review" && section !== "profile" && section !== "search") return;
    const controller = new AbortController();
    void fetch("/api/agent-demo?view=profile", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<DemoProfile> : undefined)
      .then(value => { if (!controller.signal.aborted && value) setProfile(value); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [section]);

  useEffect(() => {
    if (section !== "review" || !data || !window.location.hash) return;
    const hash = window.location.hash;
    if (handledReviewHash.current === hash) return;
    const runId = decodeURIComponent(hash.replace(/^#assessment-/, ""));
    if (!data.runs.some(run => run.assessment.run_id === runId)) return;
    handledReviewHash.current = hash;
    setReviewFilter("all");
    setSelectedReviewId(runId);
  }, [data, section]);

  const reviewItems = (data?.runs ?? []).filter(run => run.assessment.decision.action !== "silence");
  const isChangeProposal = (run: Run) => run.assessment.event.event_type === "job_updated" || run.assessment.decision.action === "update";
  const reviewCounts: Record<ReviewFilter, number> = {
    all: reviewItems.length,
    new: reviewItems.filter(run => !isChangeProposal(run) && run.assessment.decision.action === "recommend" && (data?.approvals.find(item => item.run_id === run.assessment.run_id)?.status ?? "pending") === "pending").length,
    changes: reviewItems.filter(run => isChangeProposal(run) && (data?.approvals.find(item => item.run_id === run.assessment.run_id)?.status ?? "pending") === "pending").length,
    needs: reviewItems.filter(run => run.assessment.decision.action === "hold" || run.assessment.source_status === "unverified").length,
    done: reviewItems.filter(run => {
      const status = data?.approvals.find(item => item.run_id === run.assessment.run_id)?.status;
      return !!status && status !== "pending";
    }).length,
  };
  const filteredReviewItems = reviewItems.filter(run => {
    const approval = data?.approvals.find(item => item.run_id === run.assessment.run_id);
    if (reviewFilter === "new") return !isChangeProposal(run) && run.assessment.decision.action === "recommend" && (approval?.status ?? "pending") === "pending";
    if (reviewFilter === "changes") return isChangeProposal(run) && (approval?.status ?? "pending") === "pending";
    if (reviewFilter === "needs") return run.assessment.decision.action === "hold" || run.assessment.source_status === "unverified";
    if (reviewFilter === "done") return !!approval && approval.status !== "pending";
    return true;
  });
  const selectedReview = filteredReviewItems.find(run => run.assessment.run_id === selectedReviewId) ?? filteredReviewItems[0];

  async function send(action: string, runId?: string) {
    if (busy) return;
    setActionError("");
    setPendingAction({ action, runId });
    try {
      const approvedRun = action === "approve" ? data?.runs.find(run => run.assessment.run_id === runId) : undefined;
      const response = await fetch("/api/agent-demo", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, runId }),
      });
      if (!response.ok) throw new Error("요청을 처리하지 못했습니다. 상태를 확인한 뒤 다시 시도해 주세요.");
      const answer = await response.json() as Approval;
      await load();
      const assessment = approvedRun?.assessment;
      if (action === "approve" && localImportEnabled && approvedRun && answer.status === "completed"
        && assessment?.source_status === "confirmed" && assessment.verification?.status === "verified"
        && assessment.personalization?.roles.some(role => role.eligibility === "eligible")) {
        await importToRoute(approvedRun, answer);
      }
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "처리 중 오류가 발생했습니다.");
    } finally { setPendingAction(undefined); }
  }

  async function importToRoute(run: Run, approval: Approval) {
    const assessment = run.assessment;
    setImportingId(approval.run_id);
    setImportMessages(current => ({ ...current, [approval.run_id]: "" }));
    try {
      const result = await importApprovedAgentProposal({
        proposalId: approval.run_id,
        status: approval.status,
        action: assessment.decision.action,
        sourceStatus: assessment.source_status,
        verificationStatus: assessment.verification?.status ?? null,
        eligible: !!assessment.personalization?.roles.some(role => role.eligibility === "eligible"),
        draft: approval.draft,
      });
      setImportResults(current => ({ ...current, [approval.run_id]: { relationSaved: result.relationSaved } }));
      const notice = result.operation === "created" ? "승인한 공고를 ROUTE 지원 캘린더에 등록했습니다."
        : result.operation === "updated" ? "승인한 변경을 ROUTE 지원 캘린더에 반영했습니다."
        : result.operation === "already_linked" ? "이미 같은 ROUTE 공고에 연결되어 있습니다."
        : "같은 공고가 있어 중복 등록하지 않고 기존 ROUTE 공고에 연결했습니다.";
      setImportMessages(current => ({ ...current, [approval.run_id]: result.relationSaved
        ? notice
        : `${notice} 다만 Agent 제안 ID 연결 기록을 저장하지 못했습니다. 같은 제안으로 다시 가져와 연결을 복구할 수 있습니다.` }));
    } catch (cause) {
      setImportMessages(current => ({ ...current, [approval.run_id]: cause instanceof Error
        ? `승인은 완료됐지만 ROUTE 지원 캘린더 등록에 실패했습니다: ${cause.message}`
        : "승인은 완료됐지만 ROUTE 지원 캘린더 등록에 실패했습니다." }));
    } finally { setImportingId(undefined); }
  }

  return <div className="app-shell agent-app-shell">
    <Sidebar view="home" onNavigate={() => {}} jobCount={0} pendingCount={0} mobileOpen={mobileMenuOpen}
      onMobileChange={setMobileMenuOpen} triggerRef={menuTriggerRef} agentMode agentDemoEnabled agentSection={section}
      agentPendingCount={data?.approvals.filter(item => item.status === "pending").length ?? 0}
      />
    <div className="main-shell">
      <header className="topbar"><div className="topbar-title">
        <button className="icon-button mobile-menu-toggle" ref={menuTriggerRef} aria-label={mobileMenuOpen ? "메뉴 닫기" : "메뉴 열기"} aria-expanded={mobileMenuOpen} aria-controls="app-navigation" onClick={() => setMobileMenuOpen(open => !open)}><Menu size={20}/></button>
        <span>{sectionTitles[section]}</span>
      </div><div className="topbar-meta"><span className="topbar-date">{today.replaceAll("-", ".")}</span></div></header>
      <main className="agent-demo" data-section={section}>
    <div className="agent-demo-heading">
      <div><Link className="text-button" href="/">← ROUTE 대시보드</Link>
        <h1 tabIndex={-1}>{sectionTitles[section]}</h1>
        <p className="muted">{section === "review" ? "새 추천과 변경 사항을 확인하고, 지원 일정 반영 여부를 결정합니다." : section === "search" ? "검색 조건과 저장된 프로필로 채용 기회를 탐색합니다." : section === "profile" ? "저장된 프로필을 바탕으로 채용 기회를 분석합니다." : "채용 기회 탐색과 판단 결과의 실행 내역을 확인합니다."}</p>
        {section === "review" && <p className="muted">{localImportEnabled
          ? "공식 출처·원문 검증·지원 자격을 모두 확인한 실제 공고는 승인과 함께 ROUTE 지원 캘린더에 등록됩니다."
          : "이 계정의 ROUTE 저장소 연동이 구성되지 않아 승인 후 캘린더 자동 등록을 사용할 수 없습니다."}</p>}
      </div>
      {section === "review" && data?.mode === "scripted" && <div className="agent-demo-controls">
        <div className="agent-actions">
        <button className="button secondary" disabled={!data || busy || data.playing || data.step === data.total} onClick={() => void send("step")}>다음 예시</button>
        <button className="button primary" disabled={!data || busy || data.playing || data.step === data.total} onClick={() => void send("start")}>{data?.playing ? "재생 중…" : "예시 흐름 보기"}</button>
        </div>
      </div>}
    </div>
    {error && <p className="alert error" role="alert">{error}</p>}
    {actionError && <p className="alert error" role="alert">{actionError}</p>}
      {data && section === "search" && <AgentSearch refreshCalendar={load} profile={profile} scripted={data.mode === "scripted"}/>}
    {data && section === "search" && <AgentWorkspace postings={data.postings} reassessing={data.profile_reassessment} refresh={load} onProfileChange={setProfile} collectionOnly/>}
    {section === "review" && <section className="agent-review-inbox" id="review" aria-labelledby="agent-events">
      <div className="agent-review-inbox-heading"><div><h2 id="agent-events">채용 기회 제안</h2><span>{reviewCounts.all}개 제안 · {data?.approvals.filter(item => item.status === "pending").length ?? 0}건 승인 대기</span></div></div>
      <div className="agent-review-tabs" role="tablist" aria-label="검토 상태">
        {([["all", "전체"], ["new", "신규 추천"], ["changes", "변경 제안"], ["needs", "확인 필요"], ["done", "처리 완료"]] as const).map(([key, label]) =>
          <button type="button" role="tab" aria-selected={reviewFilter === key} className={reviewFilter === key ? "is-active" : ""} key={key} onClick={() => setReviewFilter(key)}>{label}<span>{reviewCounts[key]}</span></button>)}
      </div>
      {!data && !error && <p className="agent-empty" role="status">검토 목록을 불러오는 중입니다.</p>}
      {data && !reviewItems.length && <div className="agent-empty"><h3>검토할 제안이 없습니다</h3>
        {data.mode === "scripted" ? <>
          <p>프로필에 맞는 채용 기회를 탐색하거나 예시 흐름을 확인해 보세요.</p>
          <div className="agent-actions"><button className="button primary" disabled={busy || data.playing || data.step >= data.total} onClick={() => void send("step")}>예시 추천 보기</button><Link className="button secondary" href={careerRoutes.search}>채용 기회 탐색</Link></div>
        </> : <>
          <p>새 제안이 도착하면 이곳에서 판단 근거를 확인하고 검토할 수 있습니다.</p>
          <Link className="button primary" href={careerRoutes.search}>채용 기회 탐색</Link>
        </>}
      </div>}
      {!!reviewItems.length && <div className="agent-review-layout">
        <nav className="agent-review-list" aria-label="채용 기회 제안">
          {filteredReviewItems.length ? filteredReviewItems.map(run => {
            const a = run.assessment;
            const approval = data?.approvals.find(item => item.run_id === a.run_id);
            const status = a.decision.action === "hold" ? "확인 필요" : approval ? statusLabels[approval.status] ?? approval.status : isChangeProposal(run) ? "변경 제안" : actionLabels[a.decision.action];
            const changedDeadline = run.previous_deadline && a.verification ? `${deadlineText(run.previous_deadline)} → ${deadlineText(a.verification.deadline)}` : "";
            return <button type="button" key={a.run_id} className={`agent-review-item ${selectedReview?.assessment.run_id === a.run_id ? "is-selected" : ""}`} aria-current={selectedReview?.assessment.run_id === a.run_id ? "true" : undefined} onClick={() => setSelectedReviewId(a.run_id)}>
              <span className={`agent-decision agent-decision-${isChangeProposal(run) ? "update" : a.decision.action}`}>{a.decision.action === "hold" || a.source_status === "unverified" ? "확인 필요" : isChangeProposal(run) ? "변경 제안" : actionLabels[a.decision.action]}</span>
              <strong>{run.position || "직무 미확인"}</strong><span className="agent-review-company">{run.company || "기업 미확인"}</span>
              {a.verification && <span className="agent-review-item-deadline">마감 · {deadlineText(a.verification.deadline)}</span>}
              <span className="agent-review-item-reason">{changedDeadline || a.decision.reason}</span>
              <small>{status}</small>
            </button>;
          }) : <p className="agent-review-filter-empty">이 분류에 해당하는 제안이 없습니다.</p>}
        </nav>
        <div className="agent-review-detail">
        {selectedReview && (() => {
          const run = selectedReview;
          const a = run.assessment;
          const v = a.verification;
          const approval = data?.approvals.find(p => p.run_id === a.run_id);
          const registered = importResults[a.run_id]?.relationSaved || linkedProposalIds.includes(a.run_id);
          const before = deadlineText(run.previous_deadline);
          const after = deadlineText(v?.deadline ?? null);
          const routeEligible = a.source_status === "confirmed" && v?.status === "verified"
            && !!a.personalization?.roles.some(role => role.eligibility === "eligible")
            && (a.decision.action === "recommend" || a.decision.action === "update");
          return <article className="agent-card" key={a.run_id} id={`assessment-${a.run_id}`} aria-label={`${run.position} ${eventLabels[a.event.event_type] ?? a.event.event_type}`}>
            <div className="agent-card-header"><span>{eventLabels[a.event.event_type]}</span><span className={`agent-decision agent-decision-${isChangeProposal(run) ? "update" : a.decision.action}`}>{a.decision.action === "hold" || a.source_status === "unverified" ? "확인 필요" : isChangeProposal(run) ? "변경 제안" : actionLabels[a.decision.action]}</span></div>
            <h3>{run.company} · {run.position}</h3>
            <p className="agent-decision-reason">{a.error?.message ?? a.decision.reason}</p>
            {v && <p className="muted">{a.source_status === "confirmed" ? "공식 발행처 확인" : a.source_status === "unverified" ? "잠정 분석 · 발행처 미확인" : a.source_status === "fixture" ? "예시 자료" : "출처 상태 확인 전"} · {after}</p>}
            {a.source_status === "unverified" && a.source_reason && <p className="muted">출처 확인: {a.source_reason}</p>}
            {v && run.previous_deadline && before !== after && <p className="agent-change" aria-label="변경된 마감">{before} → {after}</p>}
            {!!run.condition_changes.length && <details className="agent-details"><summary>변경된 지원 조건</summary>
              <ul>{run.condition_changes.map(item => <li key={item}>{item}</li>)}</ul>
            </details>}
            {v?.roles.map(role => {
              const personal = a.personalization?.roles.find(r => r.role_id === role.role_id);
              const provisionalEligibility = personal && a.source_status === "unverified"
                ? ({ eligible: "잠정 · 프로필 대비 적합", ineligible: "잠정 · 프로필 대비 미충족", unknown: "잠정 · 자격 확인 필요" } as const)[personal.eligibility]
                : personal ? eligibilityLabels[personal.eligibility] : "판단 보류";
              const requirements = [...v!.common_required, ...role.required].filter((requirement, index, all) => all.findIndex(item => item.requirement_id === requirement.requirement_id) === index);
              return <div className="agent-fit" key={role.role_id}>
                <h4>{role.text.replace(/^#+\s*/, "")}</h4>
                <div className="agent-fit-grid">
                  <div><span>필수 자격</span><strong>{provisionalEligibility}</strong>
                    {requirements.length ? <div className="agent-requirement-scroll"><table className="agent-requirement-table"><thead><tr><th>공고 요구사항</th><th>프로필 근거</th><th>판단</th></tr></thead><tbody>
                      {requirements.map(requirement => {
                        const match = personal?.qualifications.find(item => item.requirement_id === requirement.requirement_id);
                        return <tr key={requirement.requirement_id}><td><strong>{requirement.text}</strong><small>{requirement.evidence.map(item => item.quote).join(" · ")}</small></td>
                          <td>{match?.profile_references.length ? match.profile_references.map(reference => <span className="agent-profile-reference" key={`${reference.field}-${reference.index}`}>{profileEvidence(reference, profile)}</span>) : "프로필 근거 없음"}</td>
                          <td><span className={`agent-qualification-status status-${match?.status ?? "unknown"}`}>{match?.status === "met" ? "충족" : match?.status === "unmet" ? "미충족" : "확인 필요"}</span>{match?.reason && <small>{match.reason}</small>}</td></tr>;
                      })}
                    </tbody></table></div> : <p>공고에서 필수 조건을 확인하지 못했습니다.</p>}
                  </div>
                  <div><span>역량 적합성</span><strong>{personal?.capability_fit.reason ?? "프로필 역량 비교 결과가 없습니다."}</strong></div>
                  <div><span>선호 적합성</span><strong>{personal?.preference_fit.reason ?? "프로필 선호 비교 결과가 없습니다."}</strong></div>
                  <div><span>커리어 가치</span><strong>{personal?.career_value.reason ?? "커리어 가치 판단 결과가 없습니다."}</strong></div>
                </div>
              </div>;
            })}
            {a.source_status === "unverified" && a.personalization && <p className="muted" role="note">출처가 확인되지 않아 위 개인화 자격 결과도 잠정 판단이며, 지원 자격이 확정된 것은 아닙니다.</p>}
            {v && <details className="agent-details"><summary>{a.source_status === "unverified" ? "원문 및 잠정 분석 근거" : "원문 검증 결과와 인용"}</summary>
              {a.sources.filter(s => s.kind !== "collected").map(s => <p key={s.document_id}>
                {s.url ? <a href={s.url} target="_blank" rel="noreferrer">{s.title ?? s.document_id}</a> : s.title ?? s.document_id}
              </p>)}
              {v.uncertainties.map((item, i) => <p key={i}>{item}</p>)}
              <h4>공고 원문에서 확인한 공통 조건</h4>
              {!!v.common_required.length && <><p>필수 자격</p><Quotes claims={v.common_required}/></>}
              {!!v.common_preferred.length && <><p>우대 조건</p><Quotes claims={v.common_preferred}/></>}
              <Quotes claims={[{ text: `마감 · ${deadlineText(v.deadline)}`, evidence: v.deadline.evidence }]}/>
              {v.roles.map(role => <div key={role.role_id}><h4>{role.text.replace(/^#+\s*/, "")}</h4>
                {!!role.required.length && <><p>필수 조건</p><Quotes claims={role.required}/></>}
                {role.unrestricted_evidence && <Quotes claims={[{ text: "지원 자격 제한 없음", evidence: [role.unrestricted_evidence] }]}/>}
                {!!role.preferred.length && <><p>우대 조건</p><Quotes claims={role.preferred}/></>}
                {a.personalization?.roles.find(r => r.role_id === role.role_id)?.qualifications.map((q, i) => <p key={i}>{q.reason}</p>)}
              </div>)}
              <Quotes claims={v.conflicts.map(c => ({ text: c.field, evidence: c.sources }))}/>
            </details>}
            {approval && <div className="agent-approval">
              <strong>{statusLabels[approval.status]}</strong>
              {approval.draft && approval.status === "pending" && <p>반영 대상 · {approval.draft.position}</p>}
              {approval.reason && <p>{approval.reason}</p>}
              {approval.status === "pending" && <div className="agent-actions">
                <button className="button primary" onClick={() => void send("approve", a.run_id)} disabled={busy}>
                  {pendingAction?.runId === a.run_id && pendingAction.action === "approve" ? "승인 처리 중…" : routeEligible ? "승인 및 ROUTE 캘린더 반영" : "승인 및 일정 반영"}
                </button>
                <button className="button secondary" onClick={() => void send("reject", a.run_id)} disabled={busy}>
                  {pendingAction?.runId === a.run_id && pendingAction.action === "reject" ? "거절 처리 중…" : "거절"}
                </button>
              </div>}
              {approval.status === "completed" && (a.decision.action === "recommend" || a.decision.action === "update") && <>
                {localImportEnabled && routeEligible
                  && a.personalization?.roles.some(role => role.eligibility === "eligible") && <button
                    className="button secondary" onClick={() => void importToRoute(run, approval)}
                    disabled={busy || registered}>
                    {importingId === approval.run_id ? "ROUTE 캘린더 등록 중…"
                      : registered ? "ROUTE 캘린더에 등록 완료"
                      : importResults[approval.run_id] ? "ROUTE 캘린더 연결 다시 시도" : "ROUTE 캘린더에 등록"}
                  </button>}
                {localImportEnabled && !routeEligible && (a.source_status !== "confirmed" || v?.status !== "verified"
                  || !a.personalization?.roles.some(role => role.eligibility === "eligible")) && <p className="muted" role="note">
                    공식 출처·원문 검증·지원 자격이 모두 확인된 승인 건만 ROUTE 지원 캘린더에 등록됩니다.
                  </p>}
                {!localImportEnabled && <p className="muted" role="note">계정 저장 경로와 Agent 연동이 구성되지 않아 ROUTE 캘린더 자동 등록을 사용할 수 없습니다.</p>}
                {importMessages[approval.run_id] && <div className="agent-route-result">
                  <p role="status">{importMessages[approval.run_id]}</p>
                </div>}
                {(registered || importResults[approval.run_id]) && <Link className="button secondary" href="/?view=calendar">
                  ROUTE 지원 캘린더에서 확인
                </Link>}
              </>}
            </div>}
          </article>;
        })()}
        </div>
      </div>}
    </section>}
    {data && section === "profile" && <AgentWorkspace postings={data.postings} reassessing={data.profile_reassessment} refresh={load} onProfileChange={setProfile} profileOnly/>}
    {section === "runs" && <section className="agent-run-history" aria-labelledby="agent-runs-heading">
      <div className="section-heading"><Activity size={17}/><h2 id="agent-runs-heading">에이전트 실행 기록</h2><span className="count-label">{data?.runs.length ?? 0}</span></div>
        {!data && !error && <p className="muted" role="status">실행 기록을 불러오는 중입니다.</p>}
        {data && !data.runs.length && <p className="muted">실행 기록이 없습니다.</p>}
      {data?.runs.map(run => <article className="agent-run-row" key={run.assessment.run_id}>
        <div className="agent-run-row-title"><strong>{run.company} · {run.position}</strong><span>{eventLabels[run.assessment.event.event_type] ?? run.assessment.event.event_type} · {actionLabels[run.assessment.decision.action] ?? run.assessment.decision.action}</span></div>
        <details className="agent-details"><summary>실행 ID와 도구 호출</summary>
          <p>실행 ID {run.assessment.run_id}</p><p>판단 코드 {run.assessment.decision.reason_code} · 처리 {run.assessment.elapsed_ms}ms</p>
          <p>공고 ID {run.assessment.event.job_id}</p>
          {!!run.assessment.tool_calls.length && <p>도구 호출: {run.assessment.tool_calls.join(", ")}</p>}
          {!!run.assessment.retries.length && <p>재조회: {run.assessment.retries.join(", ")}</p>}
        </details>
      </article>)}
    </section>}
      </main>
    </div>
  </div>;
}
