"use client";

import { useState, type FormEvent } from "react";
import { ProfileEditor } from "@/components/profile-editor";

export type StoredPosting = {
  job_id: string; revision: string; source_url: string | null; company: string | null; title: string | null;
  roles: string[]; warnings: string[]; captured_at: string; has_official_document: boolean;
};
type Snapshot = StoredPosting & {
  platform_summary: string | null; collected_metadata: Record<string, string | null>; versions: string[];
  documents: { document_id: string; title: string | null; origin: string; url: string | null; text: string }[];
};

const origins: Record<string, string> = {
  public_page: "공개 URL에서 조회", user_text: "본문 직접 입력", user_official_jd: "사용자 제공 JD",
  json_jd: "JSON에서 가져온 JD", public_excerpt: "공개 공고 발췌",
};
async function workspaceRequest(action: string, data?: unknown, jobId?: string, autoAssess = false) {
  const response = await fetch("/api/agent-demo", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, data, jobId, autoAssess }),
  });
  const answer = await response.json();
  if (!response.ok) throw new Error(typeof answer.detail === "string" ? answer.detail : "입력 형식이나 길이 제한을 확인해 주세요.");
  return answer;
}

export function AgentWorkspace({ postings, reassessing, refresh, onProfileChange, profileOnly = false, collectionOnly = false }: {
  postings: StoredPosting[]; reassessing: boolean; refresh: () => Promise<void>; onProfileChange: (profile: Record<string, string | string[] | null>) => void; profileOnly?: boolean; collectionOnly?: boolean;
}) {
  const [mode, setMode] = useState("capture");
  const [jsonText, setJson] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  async function perform(action: () => Promise<void>) {
    setBusy(true); setError(""); setMessage("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "요청을 처리하지 못했습니다."); }
    finally { setBusy(false); }
  }
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const inputs = new FormData(event.currentTarget);
    const autoAssess = inputs.has("auto_assess");
    const read = (key: string) => String(inputs.get(key) ?? "").trim() || null;
    void perform(async () => {
      let saved: StoredPosting[];
      if (mode === "capture") saved = await workspaceRequest("capture", read("url"), undefined, autoAssess);
      else if (mode === "import") {
        const parsed: unknown = JSON.parse(jsonText);
        const items = Array.isArray(parsed) ? parsed : (parsed as { postings?: unknown } | null)?.postings;
        if (!Array.isArray(items) || !items.length) throw new Error("공고 배열 또는 postings 배열이 필요합니다.");
        saved = await workspaceRequest("import", items, undefined, autoAssess);
      } else {
        const text = read("body");
        if (!text) throw new Error("공고 본문 또는 JD를 입력해 주세요.");
        saved = await workspaceRequest("text", [{
          job_id: read("job_id"), source_url: read("url"), company: read("company"), title: read("title"),
          platform_summary: mode === "separate" ? read("summary") : null,
          documents: [{ text, origin: mode === "text" ? "user_text" : "user_official_jd" }],
        }], undefined, autoAssess);
      }
      const notice = saved.some(item => item.warnings.length)
        ? "공고를 저장했습니다. 목록의 원문 확인 안내를 확인해 주세요."
        : `${saved.length}건을 저장했습니다.`;
      setMessage(autoAssess ? `${notice} 자동 평가 결과는 이벤트에서 확인할 수 있습니다.` : notice);
      await refresh();
    });
  }
  function showSnapshot(jobId: string, revision?: string) {
    void perform(async () => {
      const params = new URLSearchParams({ jobId, ...(revision ? { revision } : {}) });
      const response = await fetch(`/api/agent-demo?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error("공고 자료를 읽지 못했습니다.");
      setSnapshot(await response.json());
    });
  }

  return <div className="agent-workspace" aria-label="채용 기회 탐색 자료">
    {!profileOnly && <details className="agent-card agent-capture-panel">
      <summary><span>공고 직접 입력</span><small>공개 URL 조회, 본문 입력, 여러 공고 가져오기</small></summary>
      <form className="agent-form" onSubmit={add}>
        <label>입력 방법<select value={mode} onChange={event => setMode(event.target.value)}>
          <option value="capture">공개 채용공고 URL</option><option value="text">공고 본문 직접 입력</option>
          <option value="separate">플랫폼 요약과 공식 JD</option><option value="import">여러 공고 JSON 가져오기</option>
        </select></label>
        {mode === "import" ? <>
          <label>JSON 파일<input type="file" accept=".json,application/json" onChange={event => {
            const file = event.target.files?.[0];
            if (file) void perform(async () => {
              if (file.size > 1_500_000) throw new Error("JSON 파일은 1.5MB 이하로 나눠 가져와 주세요.");
              setJson(await file.text());
            });
          }}/></label>
          <label>공고 JSON<textarea value={jsonText} onChange={event => setJson(event.target.value)} rows={6}/></label>
        </> : <label>출처 URL<input name="url" type="url" maxLength={2048} required={mode === "capture"}/></label>}
        {mode !== "capture" && mode !== "import" && <>
          <div className="agent-form-row"><label>기업명<input name="company" maxLength={160}/></label><label>공고명<input name="title" maxLength={240}/></label></div>
          <label>버전 추가 대상<select name="job_id"><option value="">새 공고 또는 동일 URL의 최신 버전</option>
            {postings.map(p => <option key={p.job_id} value={p.job_id}>{p.title || p.source_url || p.job_id}</option>)}</select></label>
          {mode === "separate" && <label>플랫폼 요약<textarea name="summary" maxLength={40000} rows={3}/></label>}
          <label>{mode === "separate" ? "공식 JD" : "공고 본문"}<textarea name="body" maxLength={40000} rows={6} required/></label>
        </>}
        <label className="agent-checkbox"><input type="checkbox" name="auto_assess"/> 가져온 후 자동 평가</label>
        <button className="button primary" disabled={busy}>{mode === "capture" ? "공개 URL 조회 및 저장" : "공고 저장"}</button>
      </form>
    </details>}

    {!collectionOnly && <ProfileEditor reassessing={reassessing} onProfileChange={onProfileChange} refresh={refresh}/>}

    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="alert error">{error}</p>}
    {!profileOnly && !!postings.length && <section className="agent-card" aria-label="가져온 공고">
      <h2>가져온 공고</h2>
      {postings.map(p => <div className="agent-upload-row" key={p.job_id}>
        <div><strong>{p.title || p.source_url || "제목 미확인"}</strong>{p.company && <p>{p.company}</p>}
          <p className="muted">{p.has_official_document ? "JD 자료 있음" : "JD 자료 없음"}</p>
          {p.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div>
        <div className="agent-actions">
          <button className="button secondary" disabled={busy} onClick={() => showSnapshot(p.job_id)}>자료와 버전</button>
          <button className="button primary" disabled={busy || reassessing} onClick={() => void perform(async () => {
            await workspaceRequest("assess", undefined, p.job_id); await refresh();
          })}>평가 실행</button>
        </div>
      </div>)}
    </section>}
    {!profileOnly && snapshot && <section className="agent-card" aria-label="공고 자료 상세">
      <div className="agent-card-header"><h2>{snapshot.title || "공고 자료"}</h2><button className="text-button" onClick={() => setSnapshot(undefined)}>자료 닫기</button></div>
      <label>저장 버전 <select value={snapshot.revision} onChange={event => showSnapshot(snapshot.job_id, event.target.value)}>
        {snapshot.versions.map(version => <option key={version}>{version}</option>)}
      </select></label>
      <p>수집 시각 {new Date(snapshot.captured_at).toLocaleString("ko-KR")}</p>
      {snapshot.source_url && <p><a href={snapshot.source_url} target="_blank" rel="noreferrer">공고 출처 열기</a></p>}
      {snapshot.platform_summary && <details><summary>수집 요약</summary><pre>{snapshot.platform_summary}</pre></details>}
      {!!Object.keys(snapshot.collected_metadata).length && <details><summary>수집 필드</summary>
        <dl>{Object.entries(snapshot.collected_metadata).map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value ?? "미확인"}</dd></div>)}</dl>
      </details>}
      {snapshot.documents.map(doc => <details key={doc.document_id}>
        <summary>{doc.title || "JD 자료"} · {origins[doc.origin] ?? doc.origin}</summary>
        <pre>{doc.text}</pre>
      </details>)}
    </section>}
  </div>;
}
