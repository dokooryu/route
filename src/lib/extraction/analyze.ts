import { fetchJobPage, fetchPublicJson } from "../security/safe-fetch";
import { enrichWithOcr } from './ocr';
import { AppError } from "../security/errors";
import { extractJob } from "./extract";
import { assertKiaPublic, extractKiaJob, kiaEndpoints } from "./kia";
import { extractKakaobankJob, kakaobankEndpoint } from "./kakaobank";

export async function analyzeJobUrl(sourceUrl: string, outerSignal?: AbortSignal) {
  // Both HTML and optional public data retrieval share one 12-second budget.
  const signal = AbortSignal.any([AbortSignal.timeout(12_000), ...(outerSignal ? [outerSignal] : [])]);
  const page = await fetchJobPage(sourceUrl, signal);
  const result = extractJob(page.body, page.url, page.charset);
  const kia = kiaEndpoints(page.url);
  if (kia) {
    // Follow the public page's visibility check before any detail request; no auth or password calls.
    const visibility = await fetchPublicJson(kia.visibilityUrl, signal, { profile: "kia" });
    if (visibility.url !== kia.visibilityUrl) throw new AppError("INVALID_SOURCE_DATA", "공개 여부 확인 주소가 변경되어 직접 확인이 필요합니다.");
    assertKiaPublic(visibility.data);
    if (result.method === "json-ld" && result.draft.company && result.draft.position && result.draft.deadlineStatus !== "unknown") return result;
    const details = await fetchPublicJson(kia.detailUrl, signal, { profile: "kia" });
    if (details.url !== kia.detailUrl) throw new AppError("INVALID_SOURCE_DATA", "공고 상세 데이터 주소가 변경되어 직접 확인이 필요합니다.");
    return extractKiaJob(details.data, page.url);
  }
  const endpoint = kakaobankEndpoint(page.url);
  if (!endpoint) return enrichWithOcr(page, result, outerSignal);
  // Keep complete JobPosting data authoritative when the site starts providing it.
  if (result.method === "json-ld" && result.draft.company && result.draft.position && result.draft.deadlineStatus !== "unknown") return result;
  // The initial KakaoBank HTML contains empty fields and a current-time placeholder.
  // Read the same unauthenticated endpoint used by the public page; never save that shell.
  const response = await fetchPublicJson(endpoint, signal);
  if (response.url !== endpoint) throw new AppError("INVALID_SOURCE_DATA", "공고 상세 정보의 주소가 변경되어 확인이 필요합니다. 직접 입력해 주세요.");
  return extractKakaobankJob(response.data, page.url);
}
