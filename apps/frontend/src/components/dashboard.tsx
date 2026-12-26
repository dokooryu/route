"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, ArrowUpRight, CalendarDays, Check, ChevronRight, CircleAlert, Clock3, FolderOpen, GitCompareArrows, Menu, Infinity as InfinityIcon, LayoutGrid, Plus, Search, X } from "lucide-react";
import type { Job, JobDraft } from "@/lib/model";
import type { SupabaseConfig } from "@/lib/supabase/config";
import { statusLabels } from "@/lib/model";
import { dateLabel, daysUntil, seoulToday } from "@/lib/dates";
import { careerRoutes } from "@/lib/career-routes";
import type { PreparationInput } from "@/lib/storage/job-repository";
import { useJobStorage, type JobStorage } from "@/lib/storage/use-job-storage";
import { AuthDialog } from "./auth-dialog";
import { Calendar } from "./calendar";
import { CompactCalendar } from "./compact-calendar";
import { JobEditor } from "./job-editor";
import { JobDetail } from "./job-detail";
import { Comparison } from "./optimization/comparison";
import { Sidebar, type View } from "./sidebar";

type AgentSummaryRun = {
  company: string; position: string;
  assessment: { run_id: string; decision: { action: string }; source_status: string | null; verification: { status: string } | null };
};
type AgentSummaryApproval = { run_id: string; status: string };
type AgentSummary = { runs: AgentSummaryRun[]; approvals: AgentSummaryApproval[]; mode: string };
function useAgentSummary(enabled: boolean) {
  const [summary, setSummary] = useState<AgentSummary | null>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetch("/api/agent-demo", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<AgentSummary> : null)
      .then(value => { if (!controller.signal.aborted) setSummary(value); })
      .catch(() => { if (!controller.signal.aborted) setSummary(null); });
    return () => controller.abort();
  }, [enabled]);
  return summary;
}
function AgentReviewCard({ summary }: { summary?: AgentSummary | null }) {
  if (summary === undefined || summary === null) return <section className="agent-review-summary" aria-labelledby="agent-review-summary-title">
    <div className="agent-review-heading"><div><span className="agent-entry-kicker">ROUTE AGENT</span><h2 id="agent-review-summary-title">검토할 채용 기회</h2></div><Link className="button primary" href={careerRoutes.review}>검토 목록 열기<ArrowUpRight size={16}/></Link></div>
    <p className="muted" role="status">{summary === undefined ? "채용 기회 상태를 불러오는 중입니다." : "채용 기회 상태를 불러오지 못했습니다. 검토 목록에서 다시 확인해 주세요."}</p>
  </section>;
  const pending = summary.approvals.filter(item => item.status === "pending");
  const byId = new Map(summary.runs.map(run => [run.assessment.run_id, run]));
  const pendingRuns = pending.map(item => byId.get(item.run_id)).filter((run): run is AgentSummaryRun => !!run);
  const recommendations = pendingRuns.filter(run => run.assessment.decision.action === "recommend" && run.assessment.source_status !== "unverified").length;
  const updates = pendingRuns.filter(run => run.assessment.decision.action === "update").length;
  const confirmRuns = summary.runs.filter(run => run.assessment.source_status === "unverified"
    || run.assessment.verification?.status === "uncertain");
  const needsConfirmation = new Map(confirmRuns.map(run => [run.assessment.run_id, run])).size;
  const preview = [...pendingRuns, ...confirmRuns.filter(run => !pending.some(item => item.run_id === run.assessment.run_id))].slice(0, 3);
  return <section className="agent-review-summary" aria-labelledby="agent-review-summary-title">
    <div className="agent-review-heading"><div><span className="agent-entry-kicker">ROUTE AGENT</span><h2 id="agent-review-summary-title">검토할 채용 기회</h2></div><Link className="button primary" href={careerRoutes.review}>검토 목록 열기<ArrowUpRight size={16}/></Link></div>
    <div className="agent-review-counts" aria-label="제안 상태 요약">
      <div><span>새 추천</span><strong>{recommendations}</strong></div>
      <div><span>변경 제안</span><strong>{updates}</strong></div>
      <div><span>확인 필요</span><strong>{needsConfirmation}</strong></div>
      <div className="agent-review-pending"><span>승인 대기</span><strong>{pending.length}</strong></div>
    </div>
    {preview.length ? <ul className="agent-review-list">{preview.map(run => {
      const itemStatus = run.assessment.decision.action === "update" ? "마감 변경 제안"
        : run.assessment.source_status === "unverified" || run.assessment.verification?.status === "uncertain" ? "확인 필요"
        : run.assessment.decision.action === "hold" ? "보류" : "새 추천";
      return <li key={run.assessment.run_id}>
      <span><strong>{run.company}</strong><small>{run.position}</small></span>
      <span className="agent-review-tags"><span className="agent-review-kind">{itemStatus}</span><span className={`agent-source-tag ${run.assessment.source_status === "fixture" ? "is-fixture" : run.assessment.source_status === "confirmed" ? "is-confirmed" : "is-unverified"}`}>
        {run.assessment.source_status === "fixture" ? "예시 자료" : run.assessment.source_status === "confirmed" ? "공식 출처 확인" : "출처 확인 필요"}
      </span></span>
    </li>})}</ul> : <p className="agent-review-empty">현재 검토할 제안이 없습니다. 채용 기회 탐색에서 조건을 입력해 시작할 수 있습니다.</p>}
    <Link className="text-button" href={careerRoutes.search}>채용 기회 탐색 <ChevronRight size={15}/></Link>
  </section>;
}

function DeadlineBadge({ job, today }: { job: Job; today: string }) {
  if (job.deadlineStatus !== "scheduled") return <span className={`badge ${job.deadlineStatus}`}>{statusLabels[job.deadlineStatus]}</span>;
  const days = daysUntil(job.deadlineDate!, today);
  return <span className={`badge ${days < 0 ? "closed" : days <= 3 ? "soon" : "scheduled"}`}>{days < 0 ? "마감일 지남" : days === 0 ? "D-DAY" : `D-${days}`}</span>;
}
function JobRow({ job, today, onClick, checked, onToggle }: { job: Job; today: string; onClick: () => void; checked: boolean; onToggle: () => void }) {
  return <div className={`selectable-job-row ${checked ? "is-selected" : ""}`}><input className="job-checkbox" type="checkbox" checked={checked} onChange={onToggle} aria-label={`${job.company} ${job.position} 비교 선택`}/><button className="job-row" onClick={onClick}><span className="company-avatar">{job.company.slice(0, 1)}</span><span className="job-row-text"><strong>{job.company}</strong><span>{job.position}</span></span><DeadlineBadge job={job} today={today}/><ChevronRight size={15}/></button></div>;
}
export function Dashboard({ supabaseConfig, agentDemoEnabled = false }: { supabaseConfig: SupabaseConfig | null; agentDemoEnabled?: boolean }) {
  const storage = useJobStorage(supabaseConfig);
  const [callbackError, setCallbackError] = useState("");
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("auth_error") === "confirmation") {
      setCallbackError("이메일 확인 링크가 만료되었거나 유효하지 않습니다. 다시 로그인해 주세요.");
      url.searchParams.delete("auth_error");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
  }, []);
  return <DashboardWorkspace key={storage.sourceKey} storage={storage} supabaseConfig={supabaseConfig} callbackError={callbackError} clearCallbackError={() => setCallbackError("")} agentDemoEnabled={agentDemoEnabled}/>;
}
function DashboardWorkspace({ storage, supabaseConfig, callbackError, clearCallbackError, agentDemoEnabled }: {
  storage: JobStorage; supabaseConfig: SupabaseConfig | null; callbackError: string; clearCallbackError: () => void;
  agentDemoEnabled: boolean;
}) {
  const { jobs, ready, storageError, reload, user, authReady, accountBusy, configured } = storage;
  const [authOpen, setAuthOpen] = useState(false);
  const [accountError, setAccountError] = useState("");
  const [today, setToday] = useState("");
  const [month, setMonth] = useState({ year: 2026, month: 0 });
  const [selectedDay, setSelectedDay] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const requestedView = useSearchParams().get("view");
  const view: View = requestedView === "calendar" || requestedView === "all" || requestedView === "pending"
    || requestedView === "compare" || requestedView === "settings" ? requestedView : "home";
  const agentSummary = useAgentSummary(agentDemoEnabled);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<{ job?: Job } | null>(null);
  const [detail, setDetail] = useState<Job | null>(null);
  const [toast, setToast] = useState("");
  useEffect(() => {
    const date = seoulToday(); setToday(date); setSelectedDay(date);
    setMonth({ year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) - 1 });

    const tick = setInterval(() => setToday(seoulToday()), 60_000);

    return () => clearInterval(tick);
  }, []);
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(""), 4500); return () => clearTimeout(timer); }, [toast]);
  useEffect(() => { setSelectedIds(old => old.filter(id => jobs.some(job => job.id === id))); }, [jobs]);
  const toggleSelection = (id: string) => setSelectedIds(old => old.includes(id) ? old.filter(value => value !== id) : [...old, id]);
  function setView(next: View) {
    if (next === view) return;
    const url = new URL(window.location.href);
    if (next === "home") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.pushState(null, "", url.pathname + url.search + url.hash);
  }
  async function savePreparation(inputs: PreparationInput[]) {
    return storage.savePreparation(inputs);
  }
  async function save(draft: JobDraft, id?: string) {
    const saved = await storage.saveJob(draft, id);
    if (saved.deadlineDate) {
      setMonth({ year: Number(saved.deadlineDate.slice(0, 4)), month: Number(saved.deadlineDate.slice(5, 7)) - 1 }); setSelectedDay(saved.deadlineDate); setView("calendar");
    } else setView("pending");
    setToast(id ? "공고를 수정했습니다." : saved.deadlineDate ? "캘린더에 공고를 등록했습니다." : "공고를 미확정·상시채용 목록에 등록했습니다.");
  }
  async function remove(id: string) { await storage.removeJob(id); setToast("공고를 삭제했습니다."); }
  async function importLocal() {
    setAccountError("");
    try {
      const result = await storage.importLocalJobs();
      setToast(result.imported + "개 공고를 가져왔습니다." + (result.skipped ? " 중복 " + result.skipped + "개는 건너뛰었습니다." : ""));
    } catch (cause) { setAccountError(cause instanceof Error ? cause.message : "공고를 가져오지 못했습니다."); }
  }
  function moveMonth(delta: number) {
    const date = new Date(Date.UTC(month.year, month.month + delta, 1));
    setMonth({ year: date.getUTCFullYear(), month: date.getUTCMonth() });
    setSelectedDay(date.toISOString().slice(0, 10));
  }
  function goToday() { setMonth({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) - 1 }); setSelectedDay(today); }
  function openCalendarDay(day: string) {
    setMonth({ year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) - 1 });
    setSelectedDay(day);
    setQuery("");
    setView("calendar");
    requestAnimationFrame(() => document.querySelector<HTMLElement>("main h1")?.focus());
  }
  function exportData() {
    try {
      const blob = new Blob([JSON.stringify({ version: 1, jobs, exportedAt: new Date().toISOString() }, null, 2)], { type: "application/json" });
      const href = URL.createObjectURL(blob); const a = document.createElement("a"); a.href = href; a.download = `ROUTE-${today}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch { setToast("내보내기에 실패했습니다. 브라우저 권한을 확인해 주세요."); }
  }
  const filtered = jobs.filter(j => `${j.company} ${j.position}`.toLowerCase().includes(query.toLowerCase()));
  const upcoming = filtered.filter(j => j.deadlineDate && daysUntil(j.deadlineDate, today) >= 0).sort((a, b) => a.deadlineDate!.localeCompare(b.deadlineDate!) || (a.deadlineTime ?? "99").localeCompare(b.deadlineTime ?? "99"));
  const pending = filtered.filter(j => j.deadlineStatus !== "scheduled");
  const thisMonth = jobs.filter(j => j.deadlineDate?.startsWith(`${month.year}-${String(month.month + 1).padStart(2, "0")}`));
  const soonCount = jobs.filter(j => j.deadlineDate && daysUntil(j.deadlineDate, today) >= 0 && daysUntil(j.deadlineDate, today) <= 7).length;
  const dayJobs = filtered.filter(j => j.deadlineDate === selectedDay);
  const add = () => setEditor({});
  const viewTitles: Record<View, string> = {
    home: "홈", calendar: "지원 캘린더", all: "모든 공고",
    pending: "미확정·상시채용", compare: "지원 조합 비교", settings: "설정",
  };
  const viewTitle = viewTitles[view];
  const isJobView = view === "calendar" || view === "all" || view === "pending";
  return (
    <div className="app-shell">
      <Sidebar view={view} onNavigate={setView} jobCount={jobs.length} pendingCount={jobs.filter(job => job.deadlineStatus !== "scheduled").length} mobileOpen={mobileMenuOpen} onMobileChange={setMobileMenuOpen} triggerRef={menuTriggerRef} agentDemoEnabled={agentDemoEnabled} agentPendingCount={agentSummary?.approvals.filter(item => item.status === "pending").length ?? 0}/>
      <div className="main-shell">
        <header className="topbar"><div className="topbar-title"><button className="icon-button mobile-menu-toggle" ref={menuTriggerRef} aria-label={mobileMenuOpen ? "메뉴 닫기" : "메뉴 열기"} aria-expanded={mobileMenuOpen} aria-controls="app-navigation" onClick={() => setMobileMenuOpen(old => !old)}><Menu size={20}/></button><span>{viewTitle}</span></div><div className="topbar-meta"><span className="topbar-date">{today.replaceAll("-", ".")}</span>{configured && <div className="account-controls">{user ? <><span className="account-email" title={user.email}>{user.email}</span><button className="text-button" onClick={() => void storage.signOut()} disabled={accountBusy}>로그아웃</button></> : <button className="button secondary account-login" onClick={() => setAuthOpen(true)} disabled={!authReady}>로그인</button>}</div>}</div></header>
        <main>
          <div className="page-heading"><h1 tabIndex={-1}>{viewTitle}</h1>{(isJobView || view === "home") && <button className="button primary" onClick={add} disabled={!ready}><Plus size={17}/>공고 등록</button>}</div>
          {storageError && <div className="alert error" role="alert"><CircleAlert size={18}/><span>{storageError}</span><button className="text-button" onClick={() => void reload()}>다시 읽기</button></div>}
          {(storage.authError || callbackError) && <div className="alert error" role="alert"><CircleAlert size={18}/><span>{storage.authError || callbackError}</span><button className="text-button" onClick={() => { clearCallbackError(); storage.retryAuth(); }}>다시 확인</button></div>}
          {user && storage.localCount > 0 && <div className="account-import"><span>이 브라우저의 공고 {storage.localCount}개</span><button className="button secondary" onClick={() => void importLocal()} disabled={accountBusy || !ready}>{accountBusy ? "처리 중…" : "기존 공고 가져오기"}</button></div>}
          {accountError && <div className="alert error" role="alert">{accountError}</div>}
          {view === "home" && agentDemoEnabled && <AgentReviewCard summary={agentSummary}/>}
          {view === "home" && <div className="stats-grid">
            <div className="stat-card"><span className="stat-icon blue"><LayoutGrid size={19}/></span><div><p>전체 공고</p><strong>{jobs.length}<small>개</small></strong></div></div>
            <div className="stat-card"><span className="stat-icon indigo"><Clock3 size={19}/></span><div><p>7일 이내 마감</p><strong>{soonCount}<small>개</small></strong></div></div>
            <div className="stat-card"><span className="stat-icon violet"><CalendarDays size={19}/></span><div><p>{month.month + 1}월 마감</p><strong>{thisMonth.length}<small>개</small></strong></div></div>
            <div className="stat-card"><span className="stat-icon slate"><InfinityIcon size={19}/></span><div><p>미확정·상시채용</p><strong>{jobs.filter(job => job.deadlineStatus !== "scheduled").length}<small>개</small></strong></div></div>
          </div>}
          {view === "home" && <div className="home-schedule-grid">
            {ready && today && <CompactCalendar year={month.year} month={month.month} today={today}
              jobs={jobs} onMonth={moveMonth} onToday={goToday} onDay={openCalendarDay}/>}
            <section className="side-card home-upcoming">
              <div className="side-card-heading"><h2>다가오는 마감</h2><Link className="text-button" href="/?view=calendar">지원 캘린더 <ChevronRight size={15}/></Link></div>
              {upcoming.length ? upcoming.slice(0, 5).map(job => <JobRow key={job.id} job={job} today={today} checked={selectedIds.includes(job.id)} onToggle={() => toggleSelection(job.id)} onClick={() => setDetail(job)}/>) : <p className="day-empty">등록된 일정이 없습니다.</p>}
            </section>
          </div>}
          {view === "settings" && <div className="route-settings">
            {configured && <section className="side-card" aria-labelledby="settings-account">
              <h2 id="settings-account">계정</h2>
              <p className="muted">{!authReady ? "계정 정보를 불러오는 중입니다." : user ? user.email : "로그인하면 계정에 공고를 저장할 수 있습니다."}</p>
              {user
                ? <button className="button secondary" disabled={accountBusy} onClick={() => void storage.signOut()}>계정 로그아웃</button>
                : <button className="button secondary" disabled={!authReady} onClick={() => setAuthOpen(true)}>계정 로그인</button>}
            </section>}
            <section className="side-card" aria-labelledby="settings-storage">
              <h2 id="settings-storage">공고 저장 및 내보내기</h2>
              <p className="muted">{!ready ? "저장 정보를 확인하는 중입니다." : user ? "공고는 로그인한 계정에 저장됩니다." : "공고는 이 브라우저에 저장됩니다."}</p>
              <p className="muted">현재 저장된 공고를 JSON 파일로 다운로드할 수 있습니다.</p>
              <button className="button secondary" onClick={exportData} disabled={!ready || !!storageError || !jobs.length}>
                <ArrowDownToLine size={17}/> 저장 공고 내보내기
              </button>
            </section>
          </div>}
          {isJobView && <>
          <div className="selection-bar"><span><strong>{selectedIds.length}</strong>개 선택</span><div><button className="text-button" onClick={() => setSelectedIds([])} disabled={!selectedIds.length}>선택 해제</button><button className="button secondary" disabled={selectedIds.length < 2 || !!storageError} onClick={() => setView("compare")}><GitCompareArrows size={16}/>선택한 공고 비교하기</button></div></div>
          <div className="content-controls">
            <div className="section-heading"><h2>{view === "calendar" ? "월간 일정" : view === "all" ? "전체 목록" : "미확정·상시채용 목록"}</h2>{view !== "calendar" && <span className="count-label">{view === "all" ? filtered.length : pending.length}</span>}</div>
            <div className="control-actions">
              <label className="search-input"><Search size={16}/><input aria-label="기업명 또는 직무 검색" placeholder="기업명, 직무 검색" value={query} onChange={event => setQuery(event.target.value)}/>{query && <button onClick={() => setQuery("")} aria-label="검색 지우기"><X size={14}/></button>}</label>
              <button className="icon-button export-button" title="저장 공고 내보내기" aria-label="저장 공고 내보내기" onClick={exportData} disabled={!ready || !!storageError || !jobs.length}><ArrowDownToLine size={17}/></button>
            </div>
          </div>
          {!ready || !today || !selectedDay ? <div className="loading-state" role="status">불러오는 중…</div> : view === "calendar" ? (
            <div className="workspace-grid">
              <div>
                <Calendar year={month.year} month={month.month} today={today} selected={selectedDay} jobs={filtered} selectedIds={selectedIds} onToggleSelection={toggleSelection} onMonth={moveMonth} onToday={goToday} onDay={setSelectedDay} onJob={setDetail}/>
                <section className="day-detail"><div className="section-heading"><h3>{dateLabel(selectedDay)}</h3><span className="muted">{dayJobs.length}개 일정</span></div>{dayJobs.length ? dayJobs.map(job => <JobRow key={job.id} job={job} today={today} checked={selectedIds.includes(job.id)} onToggle={() => toggleSelection(job.id)} onClick={() => setDetail(job)}/>) : <p className="day-empty">등록된 일정이 없습니다.</p>}</section>
              </div>
              <aside className="right-column">
                <section className="side-card"><div className="side-card-heading"><h3>다가오는 마감</h3><span className="side-card-count">{upcoming.length}</span></div>{upcoming.length ? upcoming.slice(0, 4).map(job => <JobRow key={job.id} job={job} today={today} checked={selectedIds.includes(job.id)} onToggle={() => toggleSelection(job.id)} onClick={() => setDetail(job)}/>) : <div className="side-empty"><CalendarDays size={26} strokeWidth={1.4}/><p>예정된 마감이 없습니다.</p></div>}</section>
                <section className="side-card"><div className="side-card-heading"><h3>미확정·상시채용</h3><button className="icon-button" onClick={() => setView("pending")} aria-label="미확정·상시채용 전체 보기"><ArrowUpRight size={16}/></button></div>{pending.length ? pending.slice(0, 3).map(job => <JobRow key={job.id} job={job} today={today} checked={selectedIds.includes(job.id)} onToggle={() => toggleSelection(job.id)} onClick={() => setDetail(job)}/>) : <p className="pending-empty">등록된 공고가 없습니다.</p>}</section>
              </aside>
            </div>
          ) : (
            <div className="list-card">{(view === "all" ? filtered : pending).length ? (view === "all" ? filtered : pending).map(job => <JobRow key={job.id} job={job} today={today} checked={selectedIds.includes(job.id)} onToggle={() => toggleSelection(job.id)} onClick={() => setDetail(job)}/>) : <div className="list-empty"><FolderOpen size={30} strokeWidth={1.2}/><h3>{query ? "검색 결과가 없습니다." : "등록된 공고가 없습니다."}</h3>{!query && <button className="button primary" onClick={add}><Plus size={16}/>공고 등록</button>}</div>}</div>
          )}
          </>}
          {ready && today && <div hidden={view !== "compare"}><Comparison jobs={jobs} selectedIds={selectedIds} today={today} onSelection={setSelectedIds} onSavePreparation={savePreparation} onEdit={job => setEditor({ job })}/></div>}
        </main>
      </div>
      {authOpen && <AuthDialog supabaseConfig={supabaseConfig} onClose={() => setAuthOpen(false)}/>}
      {editor && <JobEditor job={editor.job} existing={jobs} onSave={save} onClose={() => setEditor(null)}/>}
      {detail && !editor && <JobDetail job={detail} onClose={() => setDetail(null)} onEdit={() => { setEditor({ job: detail }); setDetail(null); }} onDelete={() => remove(detail.id)}/>}
      {toast && <div className="toast" role="status"><Check size={17}/>{toast}<button aria-label="알림 닫기" onClick={() => setToast("")}><X size={15}/></button></div>}
    </div>
  );
}
