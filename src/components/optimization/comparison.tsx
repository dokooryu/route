"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { GitCompareArrows, LoaderCircle, X } from "lucide-react";
import type { Job } from "@/lib/model";
import { statusLabels } from "@/lib/model";
import { daysUntil } from "@/lib/dates";
import { filterClosingJobs, groupNearbyDeadlines } from "@/lib/optimization/groups";
import type { OptimizationResult, OptimizeCandidate } from "@/lib/optimization/types";
import { validatePreparation } from "@/lib/validation";
import type { PreparationInput } from "@/lib/storage/job-repository";
import { ComparisonResults, type ResultSnapshot } from "./comparison-results";
type Entries = Record<string, { hours: string; score: string; version: string }>;
function measurement(job: Job, entries: Entries) {
  const entry = entries[job.id];
  return entry?.version === job.updatedAt ? entry : { hours: String(job.estimatedHours ?? ""), score: String(job.priorityScore ?? ""), version: job.updatedAt };
}
function fingerprint(jobs: Job[], ids: string[], entries: Entries, daily: string, remaining: string, today: string) {
  return JSON.stringify([jobs, [...ids].sort(), jobs.filter(job => ids.includes(job.id)).map(job => {
    const values = measurement(job, entries);
    return [job.id, values.hours === "" ? null : Number(values.hours), values.score === "" ? null : Number(values.score)];
  }), daily === "" ? null : Number(daily), remaining === "" ? null : Number(remaining), today]);
}
export function Comparison({ jobs, selectedIds, today, onSelection, onSavePreparation, onEdit }: {
  jobs: Job[]; selectedIds: string[]; today: string;
  onSelection: (ids: string[]) => void;
  onSavePreparation: (inputs: PreparationInput[]) => Promise<Job[]>;
  onEdit: (job: Job) => void;
}) {
  const [tab, setTab] = useState<"direct" | "auto">("direct");
  const [within, setWithin] = useState<3 | 7 | 14>(7);
  const [gap, setGap] = useState<1 | 3 | 7>(3);
  const [daily, setDaily] = useState("");
  const [remaining, setRemaining] = useState("");
  const [entries, setEntries] = useState<Entries>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] = useState<ResultSnapshot | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { requestRef.current?.abort(); if (timeoutRef.current) clearTimeout(timeoutRef.current); }, []);
  const chosen = jobs.filter(job => selectedIds.includes(job.id));
  const closing = filterClosingJobs(jobs, today, within);
  // Group suggestions are independent of the D-day filter and never run the solver.
  const groups = groupNearbyDeadlines(jobs, today, gap).filter(group => group.jobs.length > 1);
  const currentFingerprint = fingerprint(jobs, selectedIds, entries, daily, remaining, today);
  const missing = chosen.some(job => { const value = measurement(job, entries); return value.hours === "" || value.score === ""; });
  function toggle(id: string) { onSelection(selectedIds.includes(id) ? selectedIds.filter(value => value !== id) : [...selectedIds, id]); }
  function change(job: Job, field: "hours" | "score", value: string) {
    setEntries(old => ({ ...old, [job.id]: { ...measurement(job, old), [field]: value } }));
  }
  async function compare(event: FormEvent) {
    event.preventDefault(); setError("");
    if (chosen.length < 2) { setError("비교할 공고를 2개 이상 선택해 주세요."); return; }
    if (chosen.some(job => job.deadlineStatus !== "scheduled" || !job.deadlineDate)) { setError("상시채용·미확정 공고는 마감일을 확인해 수정한 뒤 비교해 주세요."); return; }
    if (missing) { setError("선택한 모든 공고의 준비 시간과 우선순위 점수를 입력해 주세요."); return; }
    const inputs: PreparationInput[] = [];
    try {
      for (const job of chosen) {
        const value = measurement(job, entries);
        const estimatedHours = Number(value.hours), priorityScore = Number(value.score);
        validatePreparation({ estimatedHours, priorityScore });
        inputs.push({ id: job.id, estimatedHours, priorityScore, updatedAt: job.updatedAt });
      }
      for (const value of [daily, remaining]) {
        if (value === "" || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 24 || Math.abs(Number(value) * 60 - Math.round(Number(value) * 60)) > 1e-7) throw new Error("하루 가용 시간과 오늘 남은 시간을 0~24시간, 1분 단위로 입력해 주세요.");
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : "입력값을 확인해 주세요."); return; }
    setBusy(true);
    try {
      const savedJobs = await onSavePreparation(inputs);
      const cleanEntries = { ...entries }; chosen.forEach(job => { delete cleanEntries[job.id]; }); setEntries(cleanEntries);
      const comparedJobs = savedJobs.filter(job => selectedIds.includes(job.id));
      const calculatedAt = new Date().toISOString();
      const nextFingerprint = fingerprint(savedJobs, selectedIds, cleanEntries, daily, remaining, today);
      const candidates: OptimizeCandidate[] = comparedJobs.map(job => ({ id: job.id, company: job.company, position: job.position, deadlineDate: job.deadlineDate!, deadlineTime: job.deadlineTime, estimatedHours: job.estimatedHours!, priorityScore: job.priorityScore! }));
      const controller = new AbortController();
      requestRef.current = controller;
      timeoutRef.current = setTimeout(() => controller.abort(), 25_000);
      let result: OptimizationResult;
      try {
        const response = await fetch("/api/optimize", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ candidates, options: { now: calculatedAt, dailyAvailableHours: Number(daily), todayRemainingHours: Number(remaining) } }),
        });
        const payload = await response.json() as { result?: OptimizationResult; error?: { message?: string } };
        if (!response.ok) throw new Error(payload.error?.message ?? "비교 계산에 실패했습니다. 다시 시도해 주세요.");
        if (!payload.result) throw new Error("계산 결과 형식을 확인하지 못했습니다. 다시 시도해 주세요.");
        result = payload.result;
      } catch (cause) {
        if (cause instanceof Error && cause.name === "AbortError") throw new Error("계산 요청이 취소되었거나 제한 시간을 초과했습니다. 비교 대상을 줄여 다시 시도해 주세요.");
        if (cause instanceof TypeError) throw new Error("계산 서버에 연결할 수 없습니다. 서버 실행 상태를 확인해 주세요.");
        throw cause;
      } finally {
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        timeoutRef.current = null; requestRef.current = null;
      }
      setSnapshot({ result, jobs: comparedJobs, calculatedAt, fingerprint: nextFingerprint });
    } catch (cause) { setError(cause instanceof Error ? cause.message : "비교에 실패했습니다."); }
    finally { setBusy(false); }
  }
  return <div className="comparison-workspace">
    <div className="comparison-tabs" role="tablist" aria-label="비교 대상 선택 방식">
      <button role="tab" id="direct-tab" aria-controls="comparison-targets" aria-selected={tab === "direct"} onClick={() => setTab("direct")}>직접 선택</button>
      <button role="tab" id="auto-tab" aria-controls="comparison-targets" aria-selected={tab === "auto"} onClick={() => setTab("auto")}>자동 비교</button>
    </div>
    <section className="comparison-card" id="comparison-targets" role="tabpanel" aria-labelledby={tab === "direct" ? "direct-tab" : "auto-tab"}>
      {tab === "direct" ? <><div className="comparison-heading"><h2>비교할 공고 선택</h2><span className="count-label">{selectedIds.length}개 선택</span></div><p className="comparison-note">캘린더와 공고 목록에서도 선택할 수 있습니다. 마감일이 달라도 비교할 수 있습니다.</p><div className="comparison-pick-list">{jobs.length ? jobs.map(job => <label className={`comparison-pick ${selectedIds.includes(job.id) ? "is-selected" : ""}`} key={job.id}><input type="checkbox" checked={selectedIds.includes(job.id)} onChange={() => toggle(job.id)} aria-label={`${job.company} ${job.position} 비교 선택`}/><span><strong>{job.company}</strong><small>{job.position}</small></span><span>{job.deadlineDate ?? statusLabels[job.deadlineStatus]}</span></label>) : <p className="comparison-note">등록된 공고가 없습니다.</p>}</div></> : <>
        <div className="comparison-heading"><h2>마감일 기준으로 선택</h2><span className="count-label">{selectedIds.length}개 선택</span></div>
        <div className="comparison-filter"><label>마감 범위<select aria-label="마감 범위" value={within} onChange={e => setWithin(Number(e.target.value) as 3 | 7 | 14)}><option value="3">D-3 이내</option><option value="7">D-7 이내</option><option value="14">D-14 이내</option></select></label><button className="button secondary" disabled={closing.length === 0 || busy} onClick={() => onSelection(closing.map(job => job.id))}>필터 공고 선택 ({closing.length}개)</button></div>
        <div className="comparison-pick-list">{closing.length ? closing.map(job => <label className="comparison-pick" key={job.id}><input type="checkbox" checked={selectedIds.includes(job.id)} onChange={() => toggle(job.id)} aria-label={`${job.company} ${job.position} 비교 선택`}/><span><strong>{job.company}</strong><small>{job.position}</small></span><span>D-{daysUntil(job.deadlineDate!, today)}</span></label>) : <p className="comparison-note">해당 범위에 마감하는 공고가 없습니다.</p>}</div>
        <div className="comparison-filter comparison-group-heading"><h3>가까운 마감 그룹</h3><label>그룹 간격<select aria-label="그룹 간격" value={gap} onChange={e => setGap(Number(e.target.value) as 1 | 3 | 7)}><option value="1">1일 이내</option><option value="3">3일 이내</option><option value="7">7일 이내</option></select></label></div>
        <p className="comparison-note">D-day 필터와 별도로 전체 예정 공고에서 제안합니다. 같은 마감일은 한 그룹이며, 그룹의 처음과 마지막 날짜 차이가 선택한 간격 이내입니다.</p>
        <div className="comparison-groups">{groups.length ? groups.map(group => <article className="comparison-group" data-testid="comparison-group" key={group.id}><div><span className="badge scheduled">비교 추천 · {group.jobs.length}개</span><h3>{group.startDate === group.endDate ? group.startDate : `${group.startDate} ~ ${group.endDate}`}</h3><ul>{group.jobs.map(job => <li key={job.id}>{job.company} · {job.position}</li>)}</ul></div><button className="button secondary" disabled={busy} onClick={() => onSelection(group.jobs.map(job => job.id))}>이 그룹 선택</button></article>) : <p className="comparison-note">현재 간격에 비교를 추천할 공고가 없습니다.</p>}</div>
        <p className="comparison-note">자동 그룹은 선택 제안입니다. 선택한 공고에 대해 비교하기를 눌러야 계산합니다.</p>
      </>}
    </section>
    <form className="comparison-card" onSubmit={compare} noValidate>
      <div className="comparison-heading"><h2>선택한 공고 <span className="count-label">{chosen.length}개</span></h2><button className="text-button" type="button" onClick={() => onSelection([])} disabled={!chosen.length || busy}>선택 해제</button></div>
      {chosen.some(job => job.deadlineStatus === "scheduled" && job.deadlineTime === null) && <p className="comparison-note">시간 미기재 공고는 마감일 당일을 제외하고 전날까지 준비하는 기준으로 계산합니다.</p>}
      {missing && <p className="alert warning">준비 시간과 우선순위 점수를 입력해 주세요.</p>}
      <div className="comparison-candidates">{chosen.map(job => {
        const values = measurement(job, entries);
        return <div className="comparison-candidate" key={job.id}><div className="comparison-candidate-title"><strong>{job.company}</strong><span>{job.position}</span><button className="icon-button" type="button" aria-label={`${job.company} 비교 제외`} disabled={busy} onClick={() => toggle(job.id)}><X size={15}/></button></div><div className="comparison-deadline">{job.deadlineDate ? `${job.deadlineDate} · ${job.deadlineTime ?? "시간 미기재"}` : statusLabels[job.deadlineStatus]}<button type="button" className="text-button" onClick={() => onEdit(job)} disabled={busy}>공고 수정</button></div><div className="comparison-inputs"><label>준비 시간 (시간)<input type="number" min="0" step="any" value={values.hours} placeholder="예: 3.5" aria-label={`${job.company} 준비 시간`} disabled={busy} onChange={e => change(job, "hours", e.target.value)}/></label><label>우선순위 점수<input type="number" min="0" step="1" value={values.score} placeholder="예: 80" aria-label={`${job.company} 우선순위 점수`} disabled={busy} onChange={e => change(job, "score", e.target.value)}/></label></div></div>;
      })}{!chosen.length && <p className="comparison-note">위 목록이나 캘린더에서 비교할 공고를 선택하세요.</p>}</div>
      <div className="comparison-availability"><h3>사용 가능한 준비 시간</h3><div className="comparison-inputs"><label>하루 가용 시간<input type="number" min="0" max="24" step="any" value={daily} placeholder="예: 3" disabled={busy} onChange={e => setDaily(e.target.value)}/></label><label>오늘 남은 시간<input type="number" min="0" max="24" step="any" value={remaining} placeholder="예: 2" disabled={busy} onChange={e => setRemaining(e.target.value)}/></label></div></div>
      <details className="comparison-assumptions"><summary>계산 기준</summary><ul><li>Asia/Seoul 기준으로 준비를 여러 날에 나누어 할 수 있다고 가정합니다.</li><li>오늘은 현재 시각부터 남은 시간을 사용합니다. 이후 날짜는 마감 시각까지 사용할 수 있는 시간과 하루 한도 중 작은 값을 반영합니다.</li><li>마감 시간이 미기재된 공고는 당일 시간을 제외합니다. 원본 데이터의 시간은 변경하지 않습니다.</li><li>점수는 0 이상의 정수, 시간은 1분 단위입니다. 입력한 시간과 점수는 비교할 때 저장됩니다.</li><li>마감순 누적 시간 제약을 검사하는 Branch &amp; Bound로 선택·제외를 분기합니다. 계산 한도 초과 시 대상을 줄여야 하며 근사해는 표시하지 않습니다.</li></ul></details>
      {error && <p className="alert error" role="alert">{error}</p>}
      <div className="comparison-run"><span>{chosen.length}개 공고 비교 대상</span><button className="button primary" type="submit" disabled={busy}>{busy ? <LoaderCircle size={17} className="spin"/> : <GitCompareArrows size={17}/>} {busy ? "계산 중…" : "비교하기"}</button></div>
    </form>
    {snapshot && <ComparisonResults snapshot={snapshot} stale={snapshot.fingerprint !== currentFingerprint}/>}
  </div>;
}