"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LoaderCircle } from "lucide-react";
import { careerRoutes } from "@/lib/career-routes";

type Observation = { signal: string; note: string; references: string[] };
type Step = {
  tool: string; query?: string; strategy?: string; status?: string; reason?: string; hypothesis?: string;
  observations?: Observation[]; references?: string[]; signals?: string[]; result_ids?: string[];
  duplicates?: number; new_candidates?: number; candidate_id?: string; outcome?: string;
};
type Candidate = { id: string; title: string; url: string; source: string; query: string; snippet: string;
  capture_status: string | null; capture_error?: string | null; outcome: string | null; reason: string | null; assessment_id: string | null;
  provisional_analysis: boolean };
type SearchRun = {
  id: string; mode: "offline" | "live"; status: "running" | "completed" | "partial";
  stop_reason: string | null; stop_detail: string | null; queries: number; pages: number; verifications: number;
  model_calls: number; tokens: number | null; duplicates: number; provisional_analyses: number; steps: Step[]; candidates: Candidate[];
  stage: "collection" | "verification" | "pipeline" | null;
  pool: { id: string; body_characters: number; official_source_status: string; probable_posting_group: string | null }[];
  collector_metrics?: Record<string, number>;
  tavily_credits: number | null;
  estimated_cost_usd: number | null;
};
type SearchView = { runs: SearchRun[]; live_available: boolean; verification_available: boolean };

const reasons: Record<string, string> = {
  planner_stop: "탐색 완료", no_verified_opportunities: "확인된 신규 지원 기회 없음",
  query_budget: "검색 횟수 한도", page_budget: "원문 조회 한도", verification_budget: "상세 검증 한도",
  model_call_budget: "탐색 실행 횟수 한도", token_budget: "요청 처리량 한도", time_budget: "실행 시간 한도",
  openai_response_incomplete: "모델 응답 미완료",
  no_results: "검색 결과 없음", search_source_failure: "검색 공급자 조회 실패", search_execution_error: "탐색 실행 오류",
  collection_complete: "후보 수집 완료",
  tavily_network_permission_denied: "웹 검색 연결이 차단되었습니다.",
  tavily_usage_unavailable: "웹 검색 사용량을 확인할 수 없습니다.",
};
const stageLabels: Record<NonNullable<SearchRun["stage"]>, string> = {
  collection: "후보 수집",
  verification: "저장 후보 검증",
  pipeline: "후보 수집 및 검증",
};
const strategyLabels: Record<string, string> = {
  KEYWORD: "첫 검색",
  PROFILE: "프로필 기반 검색",
  GENERALIZE: "범위 확장",
  SOURCE_SWITCH: "다른 출처 검색",
  REFORMULATE: "후속 검색어 조정",
};
const toolLabels: Record<string, string> = {
  read_search_history: "이전 검색 확인",
  inspect_search_results: "검색 결과 살펴보기",
  FOLLOW_LINK: "관련 공고 확인",
  VERIFY: "공고 검증",
  Duplicate: "중복 확인",
  "Eligibility Mismatch": "지원 자격 차이",
  "Vocabulary Discovery": "직무 표현 확인",
};
const stepStatusLabels: Record<string, string> = {
  ok: "완료",
  error: "오류",
  success: "완료",
};
const resultLabels: Record<string, string> = {
  eligible: "확인된 추천 · 승인 대기", ineligible: "제외 · 지원 자격 미충족", not_relevant: "제외 · 관련성 낮음", duplicate: "중복 · 개입 불필요",
  unverified: "검증 필요", listing: "관련 공고 목록", no_text: "본문 미확인 · 동적 페이지 가능",
  source_failure: "원문 조회 실패", unsupported: "지원하지 않는 자료 형식", no_results: "검색 결과 없음",
  closed: "제외 · 공식 모집 종료",
};
const captureLabels: Record<string, string> = {
  ACCESS_RESTRICTED: "사이트 접근 제한",
  FETCH_FAILED: "원문 연결 실패",
  DYNAMIC_BODY_UNAVAILABLE: "공개 렌더링 후에도 JD 본문 미확인",
  INVALID_SOURCE_DATA: "원문 형식 해석 실패",
};
const searchErrors: Record<string, string> = {
  SEARCH_PROFILE_REQUIRED: "내 프로필을 먼저 저장해 주세요.",
  SEARCH_TERMS_REQUIRED: "검색 키워드나 프로필의 희망 직무 또는 기술을 입력해 주세요.",
  LIVE_SEARCH_UNAVAILABLE: "현재 실제 탐색을 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.",
  LIVE_SEARCH_BUDGET_EXHAUSTED: "현재 검색 한도에 도달했습니다. 잠시 후 다시 시도해 주세요.",
  LIVE_SEARCH_IN_PROGRESS: "다른 실제 탐색이 진행 중입니다.",
};

export function AgentSearch({ refreshCalendar, profile, scripted = false }: {
  refreshCalendar: () => Promise<void>;
  profile?: Record<string, string | string[] | null>;
  scripted?: boolean;
}) {
  const [view, setView] = useState<SearchView>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [selectedRun, setSelectedRun] = useState("");
  const mode = scripted ? "offline" : view?.verification_available ? "live" : "collect";
  const canSearch = !!view && (scripted || view.live_available);
  const active = view?.runs[0];
  const running = active?.status === "running";
  const shown = running ? active : view?.runs.find(run => run.id === selectedRun) ?? active;
  const profileValues = (key: string) => {
    const value = profile?.[key];
    return (Array.isArray(value) ? value : typeof value === "string" && value ? [value] : []).filter(Boolean);
  };
  const appliedPreferences = ["preferred_roles", "preferred_career_levels", "preferred_employment_types", "preferred_regions", "preferred_work_conditions"]
    .flatMap(profileValues);
  function processLabel(run: SearchRun, step: "search" | "body" | "verification" | "personalization" | "decision") {
    const assessed = run.candidates.filter(item => item.assessment_id).length;
    const decided = run.candidates.filter(item => item.outcome).length;
    if (step === "search") return run.queries ? (run.status === "running" && run.stage === "collection" ? "진행 중" : run.status === "partial" ? `일부 완료 · ${run.queries}회` : run.status === "completed" ? `완료 · ${run.queries}회` : `탐색 완료 · ${run.queries}회`) : run.status === "running" ? "대기 중" : "실행 정보 없음";
    if (step === "body") {
      const count = run.pool.filter(item => item.body_characters > 0).length || run.collector_metrics?.body_acquired || 0;
      return count ? `${count}건 확보` : run.status === "running" && (run.stage === "collection" || run.stage === "pipeline") ? "수집 중" : "확보 정보 없음";
    }
    if (step === "verification") return run.verifications ? (run.status === "running" && run.stage === "verification" ? "진행 중" : run.status === "partial" ? `일부 완료 · ${run.verifications}건` : run.status === "completed" ? `완료 · ${run.verifications}건` : `${run.verifications}건 처리`) : run.status === "running" && (run.stage === "verification" || run.stage === "pipeline") ? "진행 중" : "검증 정보 없음";
    if (step === "personalization") return assessed ? `${assessed}건 결과 연결` : "평가 결과 없음";
    return decided ? `${decided}건 행동 결정` : "행동 정보 없음";
  }
  const progressTone = (value: string) => value === "진행 중" || value === "수집 중" ? "is-current" : value.startsWith("완료") ? "is-complete" : "is-unknown";

  const load = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch("/api/agent-demo?view=search", { cache: "no-store", signal });
    if (!response.ok) throw new Error("탐색 상태를 읽지 못했습니다.");
    const nextView = await response.json() as SearchView;
    setView(nextView);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => void load(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("탐색 상태를 읽지 못했습니다.");
    });
    refresh();
    const interval = running ? setInterval(refresh, 1300) : undefined;
    return () => { controller.abort(); clearInterval(interval); };
  }, [load, running]);

  useEffect(() => {
    if (active && active.status !== "running") void refreshCalendar();
  }, [active?.id, active?.status, refreshCalendar]);

  async function submit(payload: object) {
    setPending(true); setError("");
    try {
      const response = await fetch("/api/agent-demo", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const { detail } = await response.json();
        throw new Error(searchErrors[detail] ?? "요청을 시작하지 못했습니다.");
      }
      setSelectedRun("");
      await load();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "탐색을 시작하지 못했습니다."); }
    finally { setPending(false); }
  }

  function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSearch || pending || running) return;
    const inputs = new FormData(event.currentTarget);
    const terms = (name: string) => String(inputs.get(name) ?? "").split(/[,\n]/)
      .map(term => term.trim()).filter(Boolean).slice(0, 6);
    void submit({ action: "search", data: {
      keywords: terms("keywords"), industries: terms("industries"), live: mode !== "offline",
      collect_only: mode === "collect",
    } });
  }

  return <section id="search" className="agent-card agent-search" aria-label="채용 기회 탐색">
    <div className="agent-search-intro"><h2 id="agent-search-title">검색 조건</h2>
      <p>희망 직무와 조건을 기준으로 공고를 찾고, 확인된 내용과 판단 결과를 살펴보세요.</p></div>
    {profile && <section className="agent-search-profile" aria-label="현재 적용 중인 프로필 조건">
      <div><strong>프로필 탐색 조건</strong><span>{appliedPreferences.length ? `${appliedPreferences.length}개 조건 적용` : "저장된 희망 조건 없음"}</span></div>
      {appliedPreferences.length ? <ul>{appliedPreferences.map((value, index) => <li key={`${value}-${index}`}>{value}</li>)}</ul>
        : <p>내 프로필에서 희망 직무와 근무 조건을 저장하면 탐색에 함께 반영됩니다.</p>}
    </section>}
    <form className="agent-form" onSubmit={start}>
      <div className="agent-search-form-grid">
        <label>검색 키워드<input name="keywords" maxLength={240} placeholder="AI, 개발"/></label>
        <label>확인할 산업군<input name="industries" maxLength={240} placeholder="의료, 제조"/></label>
        <label>탐색 방식<select name="mode" value={mode} disabled>
          <option value={mode}>{scripted ? "오프라인 검색" : mode === "live" ? "실제 웹 · 수집 및 검증" : "실제 웹 · 후보 수집"}</option>
        </select></label>
      </div>
      <p className="muted">키워드를 비우면 저장한 프로필의 희망 직무와 보유 기술을 사용합니다. 실제 웹 검색 결과는 원문 검증 후 판단하며, 프로필 조건은 탐색에 함께 반영됩니다.</p>
      <button type="submit" className="button primary agent-search-submit" disabled={!canSearch || pending || running}>{pending ? "탐색 시작 중…" : running ? "탐색 중…" : "채용 기회 탐색"}</button>
    </form>
    {error && <p className="alert error" role="alert">{error}</p>}
    {view && !canSearch && <p className="muted">현재 웹 검색을 시작할 수 없습니다. 아래에서 채용공고 URL을 직접 입력할 수 있습니다.</p>}
    <div role="status" className={pending || running ? "agent-search-feedback is-running" : shown ? `agent-search-feedback ${shown.status === "partial" ? "is-stopped" : ""}` : undefined}>
      {pending || running ? <>
        <LoaderCircle size={22} className="agent-search-spinner" aria-hidden="true"/>
        <div><strong>{running ? "채용 기회 탐색 중" : "탐색 시작 중"}</strong>
          <p>{running && active?.stage ? stageLabels[active.stage] : "검색 요청을 준비하고 있습니다."}
            {running && active && ` · 검색 ${active.queries}회 · 후보 ${active.candidates.length}건`}</p></div>
        {(active?.mode ?? (scripted ? "offline" : "live")) === "offline" && <span className="agent-source-tag is-fixture">오프라인 검색</span>}
      </> : shown && <div>
        <strong>{shown.status === "partial" ? "탐색이 중단되었습니다" : shown.candidates.length ? "탐색 완료" : "찾은 공고가 없습니다"}</strong>
        <p>{shown.stop_reason && reasons[shown.stop_reason] !== "탐색 완료" ? `${reasons[shown.stop_reason] ?? "탐색을 끝까지 진행하지 못했습니다."} · ` : ""}
          검색 {shown.queries}회 · 후보 {shown.candidates.length}건
          {shown.mode === "offline" ? " · 오프라인 검색" : " · 실제 웹 탐색"}</p>
        {shown.stop_reason === "tavily_network_permission_denied" && <p>서버에서 검색 서비스에 연결할 수 없습니다. 연결이 복구되면 다시 시도해 주세요.</p>}
      </div>}
    </div>
    {shown && (!pending || running) && <div aria-label="탐색 진행 및 결과">
      {!running && view && view.runs.length > 1 && <label>탐색 실행
        <select value={shown.id} onChange={event => setSelectedRun(event.target.value)}>
          {view.runs.map(run => <option key={run.id} value={run.id}>{run.id}{run.id === active?.id ? " · 최근" : ""}</option>)}
        </select>
      </label>}
      <div className="agent-search-metrics" aria-label="탐색 집계">
        <div><span>공고 후보</span><strong>{shown.candidates.length}</strong><small>건</small></div>
        <div><span>본문 확보</span><strong>{shown.stage ? shown.pool.filter(item => item.body_characters > 0).length : shown.collector_metrics?.body_acquired ?? 0}</strong><small>건</small></div>
        <div><span>공식 출처 확인</span><strong>{shown.pool.filter(item => item.official_source_status === "confirmed" && item.body_characters > 0).length}</strong><small>건</small></div>
      </div>
      <ol className="agent-search-progress" aria-label="서버에서 확인한 탐색 과정">
        {([["search", "채용공고 탐색"], ["body", "원문 수집"], ["verification", "공고 검증"], ["personalization", "개인화 판단"], ["decision", "최종 행동 결정"]] as const).map(([key, label]) => {
          const value = processLabel(shown, key);
          return <li className={progressTone(value)} key={key}><span>{label}</span><strong>{value}</strong></li>;
        })}
      </ol>
      <details className="agent-details agent-search-detail"><summary>탐색 과정과 수집 현황</summary>
      <p>검색 {shown.queries}회 · 원문 조회 {shown.pages}회 · 중복 {shown.duplicates}건 · 잠정 분석 {shown.provisional_analyses}건 · 상세 검증 {shown.verifications}건</p>
      {shown.stage && <p>후보 {shown.pool.length}건 · 본문 확보 {shown.pool.filter(item => item.body_characters > 0).length}건 · 공식 발행처 확인 {shown.pool.filter(item => item.official_source_status === "confirmed" && item.body_characters > 0).length}건</p>}
      {shown.collector_metrics?.captures_attempted ? <p>
        본문 확보 {shown.collector_metrics.body_acquired}/{shown.collector_metrics.captures_attempted}
        {" · 기한 내 공식 공고와 직무 일치 "}{shown.collector_metrics.dated_open_official_matches}건
      </p> : null}
      {!running && view?.verification_available && view.runs
        .filter(run => run.stage === "collection" && run.status !== "running" && run.candidates.length)
        .map(run => <button type="button" className="button" key={run.id} disabled={pending}
          onClick={() => void submit({ action: "verifyCollection", runId: run.id })}>
          저장된 공고 {run.candidates.length}건 검증
        </button>)}
      {shown.stop_detail && <p>{shown.stop_detail}</p>}
      </details>
      {!!shown.steps.length && <details><summary>검색어별 세부 과정</summary>
        <p className="muted">검색어별 결과와 이후 범위 확장을 순서대로 표시합니다. ‘검색 결과 없음’은 해당 검색어에서 결과를 찾지 못했다는 뜻입니다.</p><ol>
        {shown.steps.map((step, index) => <li key={index}>
          <strong>{(step.strategy && strategyLabels[step.strategy]) ?? step.strategy ?? toolLabels[step.tool] ?? step.tool}</strong> {step.query ?? step.candidate_id}
          {step.status && <span> · {resultLabels[step.status] ?? stepStatusLabels[step.status] ?? step.status}</span>}
          {step.outcome && <span> · {resultLabels[step.outcome]}</span>}
          {step.reason && <p>{step.reason}</p>}
          {step.hypothesis && <p>검색 가설 · {step.hypothesis}</p>}
          {!!step.signals?.length && <p>{step.signals.join(" · ")}</p>}
          {step.observations?.map((note, noteIndex) => <p key={noteIndex}>{toolLabels[note.signal] ?? note.signal} · {note.note} {note.references.join(", ")}</p>)}
          {!!step.result_ids?.length && <p>결과 {step.result_ids.join(", ")}</p>}
        </li>)}
      </ol></details>}
      {!!shown.candidates.length && <section className="agent-search-results" aria-label="찾은 공고">
        <h3>찾은 공고</h3><ul>{shown.candidates.map(item => <li className="agent-search-result" key={item.id}>
          <div className="agent-search-result-heading"><strong>{item.title || "제목 미확인"}</strong><span className={item.provisional_analysis ? "agent-search-status provisional" : "agent-search-status"}>
            {item.provisional_analysis ? "잠정 분석 · 승인 및 일정 등록 불가" : resultLabels[item.outcome ?? item.capture_status ?? ""] ?? "검증 전"}
          </span></div>
          <p className="muted">{item.source}{item.query ? ` · 검색어 ${item.query}` : ""}</p>
          {item.reason && <p>{item.reason}</p>}
          {item.capture_error && <p className="muted">{captureLabels[item.capture_error] ?? "조회 상태 · " + item.capture_error}</p>}
          {item.assessment_id && <a href={`${careerRoutes.review}#assessment-${encodeURIComponent(item.assessment_id)}`}>검토 결과 보기 →</a>}
          {shown.mode === "live" && /^https?:\/\//i.test(item.url) && <p><a href={item.url} target="_blank" rel="noreferrer">출처 열기</a></p>}
        </li>)}</ul>
      </section>}
      {shown.status !== "running" && <details><summary>탐색 실행 기록</summary>
        <p>실행 ID {shown.id} · {shown.mode === "offline" ? "처리 단계" : "모델 호출"} {shown.model_calls}회
          {shown.tokens !== null && ` · 토큰 ${shown.tokens.toLocaleString()}개`}</p>
        {shown.tavily_credits !== null && <p>Tavily {shown.tavily_credits} 크레딧
          {shown.estimated_cost_usd !== null && ` · 추정 USD ${shown.estimated_cost_usd.toFixed(4)}`}</p>}
      </details>}
    </div>}
  </section>;
}
