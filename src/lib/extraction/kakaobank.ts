import { load } from "cheerio";
import type { AnalysisResult } from "../model";
import { emptyDraft } from "../model";
import { AppError } from "../security/errors";
import { parseStructuredDeadline, unknownDeadline } from "./deadline";

const KAKAOBANK_ORIGIN = "https://recruit.kakaobank.com";
export function kakaobankEndpoint(sourceUrl: string): string | null {
  const url = new URL(sourceUrl);
  if (url.origin !== KAKAOBANK_ORIGIN) return null;
  const match = url.pathname.match(/^\/jobs\/(\d+)\/?$/);
  return match ? `${KAKAOBANK_ORIGIN}/api/recruits/${match[1]}` : null;
}
function text(value: string): string {
  const document = load(value);
  document("script,style").remove();
  return document.text().replace(/\s+/g, " ").trim();
}
// This official Korean site renders receiveEndDatetime as a local wall-clock value.
// Interpret that site-specific format in the application's Asia/Seoul timezone.
// Do not apply this convention to unzoned timestamps from arbitrary sites.
function parseLocalDeadline(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return unknownDeadline();
  const normalized = value.trim();
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?$/.test(normalized)) {
    return parseStructuredDeadline(`${normalized.replace(" ", "T")}+09:00`);
  }
  return parseStructuredDeadline(normalized);
}
export function extractKakaobankJob(data: unknown, sourceUrl: string): AnalysisResult {
  const endpoint = kakaobankEndpoint(sourceUrl);
  if (!endpoint || !data || typeof data !== "object" || Array.isArray(data)) {
    throw new AppError("INVALID_SOURCE_DATA", "공고 상세 정보의 형식을 확인하지 못했습니다. 원본을 확인하거나 직접 입력해 주세요.");
  }
  const value = data as Record<string, unknown>;
  const expectedId = new URL(endpoint).pathname.split("/").at(-1);
  if (String(value.recruitNoticeSn) !== expectedId || typeof value.recruitNoticeName !== "string") {
    throw new AppError("INVALID_SOURCE_DATA", "요청한 공고와 상세 정보가 일치하지 않습니다. 직접 입력해 주세요.");
  }
  const position = text(value.recruitNoticeName);
  if (!position || position.length > 240) throw new AppError("INVALID_SOURCE_DATA", "공고의 직무명을 확인하지 못했습니다. 직접 입력해 주세요.");
  let deadline = parseLocalDeadline(value.receiveEndDatetime);
  // Only an explicit category establishes rolling hiring; a missing end date does not.
  if (deadline.status === "unknown" && !value.receiveEndDatetime && value.recruitClassName === "상시채용") {
    deadline = { date: null, time: null, status: "rolling" };
  }
  const warnings: string[] = [];
  if (deadline.warning) warnings.push(deadline.warning);
  if (deadline.status === "unknown") warnings.push("공고 상세 정보에서 정확한 마감을 확인하지 못했습니다. 직접 확인해 주세요.");
  if (deadline.status === "scheduled" && !deadline.time) warnings.push("마감 시간이 미기재되어 비워 두었습니다.");
  return {
    draft: { ...emptyDraft(sourceUrl), company: "카카오뱅크", position,
      deadlineDate: deadline.date, deadlineTime: deadline.time, deadlineStatus: deadline.status },
    method: "site-api",
    sources: { company: "site-api", position: "site-api", deadline: deadline.status === "unknown" ? null : "site-api" },
    warnings,
  };
}
