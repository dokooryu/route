import { load } from "cheerio";
import { isDate, isTime } from "../dates";
import { emptyDraft, type AnalysisResult } from "../model";
import { AppError } from "../security/errors";

const KIA_ORIGIN = "https://career.kia.com";
type RecordValue = Record<string, unknown>;
export interface KiaEndpoints {
  visibilityUrl: string;
  detailUrl: string;
  year: string;
  type: string;
  sequence: string;
}
function object(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function kiaEndpoints(sourceUrl: string): KiaEndpoints | null {
  const url = new URL(sourceUrl);
  if (url.origin !== KIA_ORIGIN || !/^\/(?:eng\/)?apply\/applyView\.kc$/.test(url.pathname)) return null;
  for (const name of ["recuYy", "recuType", "recuCls"]) {
    if (url.searchParams.getAll(name).length !== 1) throw new AppError("INVALID_SOURCE_URL", "기아 공고 URL의 연도·유형·공고 번호를 확인해 주세요.", 400);
  }
  const year = url.searchParams.get("recuYy")!;
  const type = url.searchParams.get("recuType")!;
  const sequence = url.searchParams.get("recuCls")!;
  if (!/^(?:19|20|21)\d{2}$/.test(year) || !/^[A-Z][A-Z0-9]{1,7}$/.test(type) || !/^\d{1,10}$/.test(sequence) || Number(sequence) < 1) {
    throw new AppError("INVALID_SOURCE_URL", "기아 공고 URL의 연도·유형·공고 번호 형식이 올바르지 않습니다.", 400);
  }
  const identity = { year, type, sequence: String(Number(sequence)) };
  const query = new URLSearchParams({ hgrCd: "2", lang: url.pathname.startsWith("/eng/") ? "en" : "ko", recuYy: year, recuType: type, recuCls: identity.sequence });
  return { ...identity,
    visibilityUrl: `${KIA_ORIGIN}/api/rec/AP-KM-FO-02900?${query}`,
    detailUrl: `${KIA_ORIGIN}/api/rec/AP-KM-FO-02800?${query}` };
}
function envelope(response: unknown): RecordValue {
  if (!object(response) || response.status !== 200 || !object(response.data)) {
    if (object(response) && [401, 403].includes(Number(response.status))) throw new AppError("ACCESS_RESTRICTED", "기아 사이트가 공고 데이터의 접근을 제한했습니다. 직접 입력해 주세요.");
    throw new AppError("INVALID_SOURCE_DATA", "기아 공고 데이터가 정상적으로 반환되지 않았습니다. 원본을 확인하거나 직접 입력해 주세요.");
  }
  return response.data;
}
export function assertKiaPublic(response: unknown): void {
  const data = envelope(response);
  if (!object(data.applySecret) || data.applySecret.recuNoticeSecretYn !== "N") {
    if (object(data.applySecret) && data.applySecret.recuNoticeSecretYn === "Y") {
      throw new AppError("ACCESS_RESTRICTED", "비공개 또는 비밀번호가 필요한 공고입니다. 접근 제한을 우회하지 않으며 직접 입력할 수 있습니다.");
    }
    throw new AppError("PUBLIC_STATUS_UNKNOWN", "공개된 기아 공고인지 확인하지 못했습니다. 원본을 확인하거나 직접 입력해 주세요.");
  }
}
function compactDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^(?:19|20|21)\d{6}$/.test(value)) return null;
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
  return isDate(date) ? date : null;
}
function compactTime(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}$/.test(value)) return null;
  const time = `${value.slice(0, 2)}:${value.slice(2, 4)}`;
  return isTime(time) ? time : null;
}
export function extractKiaJob(response: unknown, sourceUrl: string): AnalysisResult {
  const expected = kiaEndpoints(sourceUrl);
  const data = envelope(response);
  if (!expected || !object(data.applyInfo)) throw new AppError("INVALID_SOURCE_DATA", "기아 공고 상세 정보의 형식을 확인하지 못했습니다. 직접 입력해 주세요.");
  const value = data.applyInfo;
  if (String(value.recuYy) !== expected.year || value.recuType !== expected.type || String(value.recuCls) !== expected.sequence) {
    throw new AppError("INVALID_SOURCE_DATA", "요청한 기아 공고와 상세 정보의 식별자가 일치하지 않습니다. 직접 입력해 주세요.");
  }
  if (value.recuNoticeSecretYn !== "N" || (value.secretLoginYn != null && value.secretLoginYn !== "N")) {
    throw new AppError("ACCESS_RESTRICTED", "공고 상세 정보가 비공개이거나 로그인이 필요합니다. 접근 제한을 우회하지 않습니다.");
  }
  if (typeof value.recuNoticeNm !== "string") throw new AppError("INVALID_SOURCE_DATA", "기아 공고명을 확인하지 못했습니다. 직접 입력해 주세요.");
  const document = load(value.recuNoticeNm);
  document("script,style").remove();
  const position = document.text().replace(/\s+/g, " ").trim();
  if (!position || position.length > 240) throw new AppError("INVALID_SOURCE_DATA", "기아 공고명을 확인하지 못했습니다. 직접 입력해 주세요.");
  const result: AnalysisResult = { draft: { ...emptyDraft(sourceUrl), company: "기아", position },
    method: "site-api", sources: { company: "site-api", position: "site-api", deadline: null }, warnings: [] };
  // Respect the site's period visibility. Display-period fields are never an application deadline.
  if (value.appDispPeriodShowYn !== "Y") {
    result.warnings.push("공고에서 접수기간을 공개하지 않아 마감일과 시간을 비워 두었습니다.");
    return result;
  }
  const date = compactDate(value.applyEndDt);
  if (!date) {
    result.warnings.push("정확한 접수 종료일을 확인하지 못했습니다. 게시 종료일로 대체하지 않고 미확정으로 남겼습니다.");
    return result;
  }
  const time = compactTime(value.applyEndTm);
  result.draft.deadlineStatus = "scheduled";
  result.draft.deadlineDate = date;
  // Kia's Korean HQ application timestamps are local wall-clock values in Asia/Seoul.
  result.draft.deadlineTime = time;
  result.sources.deadline = "site-api";
  if (!time) result.warnings.push(value.applyEndTm == null || value.applyEndTm === ""
    ? "마감 시간이 미기재되어 비워 두었습니다."
    : "접수 종료 시간의 형식을 확인하지 못해 시간을 비워 두었습니다.");
  return result;
}
