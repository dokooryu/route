"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Check, CircleAlert, Link2, LoaderCircle, PenLine, Search } from "lucide-react";
import type { AnalysisResult, FieldSource, Job, JobDraft } from "@/lib/model";
import { emptyDraft } from "@/lib/model";
import { normalizeSourceUrl, validatedSourceUrl } from "@/lib/url";
import { Modal } from "./modal";
const sourceNames: Record<Exclude<FieldSource, null>, string> = { "json-ld": "구조화 데이터", html: "본문", metadata: "메타데이터", "site-api": "공고 상세 정보", ocr: "이미지 인식" };
export function JobEditor({ job, existing, onSave, onClose }: {
  job?: Job; existing: Job[]; onSave: (draft: JobDraft, id?: string) => Promise<void>; onClose: () => void;
}) {
  const [step, setStep] = useState<"url" | "review">(job ? "review" : "url");
  const [url, setUrl] = useState(job?.sourceUrl ?? "");
  const [draft, setDraft] = useState<JobDraft>(job ?? emptyDraft());
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const change = <K extends keyof JobDraft>(field: K, value: JobDraft[K]) => setDraft(old => ({ ...old, [field]: value }));
  function manual() { setDraft(emptyDraft(url)); setAnalysis(null); setError(""); setStep("review"); }
  async function analyze(event: FormEvent) {
    event.preventDefault(); setError("");
    let normalized: string;
    try {
      normalized = validatedSourceUrl(url);
      if (existing.some(j => normalizeSourceUrl(j.sourceUrl) === normalizeSourceUrl(normalized))) throw new Error("이미 등록된 URL입니다. 목록에서 기존 공고를 수정해 주세요.");
    } catch (e) { setError((e as Error).message); return; }
    setBusy(true);
    controller.current = new AbortController();
    const timeout = setTimeout(() => controller.current?.abort(), 90000);
    try {
      const response = await fetch("/api/analyze", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: normalized }), signal: controller.current.signal });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error?.message ?? "공고 분석에 실패했습니다.");
      setAnalysis(result as AnalysisResult); setDraft((result as AnalysisResult).draft); setStep("review");
    } catch (e) { setError(e instanceof Error && e.name !== "AbortError" ? e.message : "이미지 분석 시간이 초과되었거나 취소되었습니다. 다시 시도하거나 직접 입력해 주세요."); }
    finally { clearTimeout(timeout); setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setError(""); setBusy(true);
    try { await onSave(draft, job?.id); onClose(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const provenance = (field: "company" | "position" | "deadline") => {
    const source = analysis?.sources[field];
    return source ? <span className="field-source">{sourceNames[source]}에서 추출</span> : null;
  };
  return <Modal title={job ? "공고 수정" : step === "url" ? "공고 등록" : "분석 결과 확인"}
    subtitle={step === "review" ? "기업명과 마감을 확인한 뒤 저장하세요." : undefined} onClose={onClose} wide>
    <div className="steps"><span className="step active"><b>{step === "review" ? <Check size={13}/> : "1"}</b> 공고 URL</span><i/><span className={`step ${step === "review" ? "active" : ""}`}><b>2</b> 확인 및 등록</span></div>
    {step === "url" ? <form onSubmit={analyze}>
      <label className="field-label" htmlFor="posting-url">채용 공고 URL</label>
      <div className="url-input"><Link2 size={19}/><input id="posting-url" type="url" placeholder="https://careers.company.com/jobs/..." value={url} onChange={e => setUrl(e.target.value)} maxLength={2048} required autoFocus disabled={busy}/></div>
      <p className="field-help">공개된 개별 공고 URL을 입력하세요. 이미지 분석은 최대 1분이 걸립니다.</p>
      {error && <div role="alert" className="alert error"><CircleAlert size={18}/><span>{error}</span></div>}
      <button type="submit" className="button primary full" disabled={busy}>{busy ? <LoaderCircle size={17} className="spin"/> : <Search size={17}/>} {busy ? "분석 중…" : "공고 분석하기"}</button>
      <button type="button" className="text-button manual-button" onClick={manual} disabled={busy}><PenLine size={15}/> 직접 입력하기</button>
    </form> : <form onSubmit={submit}>
      {analysis && <div className="analysis-banner"><Check size={17}/><span>{analysis.method === "json-ld" ? "공고의 구조화 정보를 우선 분석했습니다." : analysis.method === "ocr" ? "공고 이미지와 본문을 함께 확인했습니다." : analysis.method === "site-api" ? "공고 상세 정보에서 확인했습니다." : analysis.method === "html" ? "공고 본문과 메타데이터를 분석했습니다." : "확인 가능한 정보를 직접 입력해 주세요."}</span></div>}
      {analysis && analysis.warnings.length > 0 && <div className="alert warning"><CircleAlert size={18}/><ul>{analysis.warnings.map(w => <li key={w}>{w}</li>)}</ul></div>}
      {analysis?.evidence && analysis.evidence.length > 0 && <details className="ocr-evidence"><summary>이미지에서 읽은 내용 확인</summary>{analysis.evidence.map(item => <div key={item.imageUrl}><a href={item.imageUrl} target="_blank" rel="noopener noreferrer">원본 공고 이미지 열기 ↗</a><pre>{item.text}</pre><small>이미지 인식 평균 신뢰도 {item.confidence}% · 숫자와 마감을 원본에서 확인하세요.</small></div>)}</details>}
      <div className="form-grid"><label>기업명 {provenance("company")}<input value={draft.company} onChange={e => change("company", e.target.value)} placeholder="채용 기업명" maxLength={160} required/></label>
        <label>직무 {provenance("position")}<input value={draft.position} onChange={e => change("position", e.target.value)} placeholder="지원할 직무명" maxLength={240} required/></label></div>
      <label className="form-field">마감 상태 {provenance("deadline")}<select value={draft.deadlineStatus} onChange={e => {
        const status = e.target.value as JobDraft["deadlineStatus"];
        setDraft(old => ({ ...old, deadlineStatus: status, ...(status !== "scheduled" ? { deadlineDate: null, deadlineTime: null } : {}) }));
      }}><option value="scheduled">마감일 지정</option><option value="rolling">상시채용</option><option value="unknown">마감 미확정</option></select></label>
      {draft.deadlineStatus === "scheduled" ? <><div className="form-grid"><label>마감일<input type="date" min="1900-01-01" max="2199-12-31" value={draft.deadlineDate ?? ""} onChange={e => change("deadlineDate", e.target.value || null)} required/></label>
        <label>마감 시간 <span className="optional">선택</span><input type="time" value={draft.deadlineTime ?? ""} onChange={e => change("deadlineTime", e.target.value || null)}/></label></div>
        <p className="field-help">Asia/Seoul 기준 · 시간이 미기재된 경우 빈칸으로 두세요. 시간이 없으면 날짜만 등록됩니다.</p></> : <p className="state-note">{draft.deadlineStatus === "rolling" ? "상시채용 목록에 보관합니다. 날짜와 시간은 저장하지 않습니다." : "미확정 목록에 보관합니다. 마감일이 확인되면 수정해 주세요."}</p>}
      <div className="form-grid"><label>준비 시간 (시간) <span className="optional">비교 시 필요</span><input type="number" min="0.016666666666666666" step="any" value={draft.estimatedHours ?? ""} onChange={e => change("estimatedHours", e.target.value === "" ? null : Number(e.target.value))} placeholder="예: 3.5"/></label>
        <label>우선순위 점수 <span className="optional">비교 시 필요</span><input type="number" min="0" step="1" value={draft.priorityScore ?? ""} onChange={e => change("priorityScore", e.target.value === "" ? null : Number(e.target.value))} placeholder="예: 80"/></label></div>
      <label className="form-field">원본 공고 URL<input type="url" value={draft.sourceUrl} onChange={e => change("sourceUrl", e.target.value)} maxLength={2048} placeholder="https://..." required/></label>
      {error && <div role="alert" className="alert error"><CircleAlert size={18}/><span>{error}</span></div>}
      <div className="modal-actions">{!job && <button type="button" className="button secondary" onClick={() => { setStep("url"); setError(""); }} disabled={busy}>이전</button>}
        <button type="submit" className="button primary" disabled={busy}>{busy ? <LoaderCircle className="spin" size={16}/> : <Check size={16}/>} {job ? "수정 내용 저장" : "확인 후 등록"}</button></div>
    </form>}
  </Modal>;
}
