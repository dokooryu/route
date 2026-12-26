"use client";
import { useState } from "react";
import { ArrowUpRight, Building2, CalendarDays, Clock3, Pencil, Trash2 } from "lucide-react";
import type { Job } from "@/lib/model";
import { statusLabels } from "@/lib/model";
import { dateLabel } from "@/lib/dates";
import { Modal } from "./modal";
export function JobDetail({ job, onEdit, onDelete, onClose }: { job: Job; onEdit: () => void; onDelete: () => Promise<void>; onClose: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    try { await onDelete(); onClose(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <Modal title="공고 상세" onClose={onClose}>
    <div className="detail-identity"><div className="company-avatar large">{job.company.slice(0, 1)}</div><div><p>{job.company}</p><h3>{job.position}</h3></div></div>
    <dl className="detail-grid"><div><dt><Building2 size={16}/>기업명</dt><dd>{job.company}</dd></div><div><dt><CalendarDays size={16}/>마감일</dt><dd>{job.deadlineStatus === "scheduled" ? dateLabel(job.deadlineDate) : statusLabels[job.deadlineStatus]}</dd></div>
      <div><dt><Clock3 size={16}/>마감 시간</dt><dd>{job.deadlineTime ? `${job.deadlineTime} (Asia/Seoul)` : "미기재"}</dd></div><div><dt>준비 시간</dt><dd>{job.estimatedHours == null ? "미입력" : `${job.estimatedHours}시간`}</dd></div><div><dt>우선순위 점수</dt><dd>{job.priorityScore ?? "미입력"}</dd></div></dl>
    <a className="source-link" href={job.sourceUrl} target="_blank" rel="noopener noreferrer">원본 공고 열기 <ArrowUpRight size={17}/><small>{job.sourceUrl}</small></a>
    <p className="field-help">지원 전 원본 공고의 마감을 확인하세요.</p>
    <p className="detail-timestamp">등록 {new Date(job.createdAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}<br/>수정 {new Date(job.updatedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}</p>
    {error && <p role="alert" className="alert error">{error}</p>}
    {confirm ? <div className="delete-confirm"><p>삭제한 공고는 복구할 수 없습니다.</p><div><button className="button secondary" onClick={() => setConfirm(false)} disabled={busy}>취소</button><button className="button danger" onClick={remove} disabled={busy}>{busy ? "삭제 중…" : "삭제 확인"}</button></div></div>
      : <div className="modal-actions split"><button className="text-button danger-text" onClick={() => setConfirm(true)}><Trash2 size={16}/> 삭제</button><button className="button primary" onClick={onEdit}><Pencil size={16}/> 공고 수정</button></div>}
  </Modal>;
}
