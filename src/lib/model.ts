export type DeadlineStatus = "scheduled" | "rolling" | "unknown";
export interface JobDraft {
  company: string;
  position: string;
  deadlineDate: string | null;
  deadlineTime: string | null;
  deadlineStatus: DeadlineStatus;
  sourceUrl: string;
  estimatedHours?: number | null;
  priorityScore?: number | null;
}
export interface Job extends JobDraft {
  id: string;
  createdAt: string;
  updatedAt: string;
}
export type FieldSource = "json-ld" | "html" | "metadata" | "site-api" | "ocr" | null;
export interface AnalysisResult {
  draft: JobDraft;
  method: "json-ld" | "html" | "site-api" | "ocr" | "manual";
  sources: Record<"company" | "position" | "deadline", FieldSource>;
  warnings: string[];
  evidence?: OcrEvidence[];
}
export const emptyDraft = (sourceUrl = ""): JobDraft => ({
  company: "", position: "", deadlineDate: null, deadlineTime: null,
  deadlineStatus: "unknown", sourceUrl,
});
export const statusLabels: Record<DeadlineStatus, string> = {
  scheduled: "마감일 지정", rolling: "상시채용", unknown: "마감 미확정",
};

export interface OcrEvidence { imageUrl: string; text: string; confidence: number }
