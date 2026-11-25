import { load, loadBuffer, type CheerioAPI } from "cheerio";
import type { AnalysisResult, OcrEvidence } from "../model";
import { validatedSourceUrl } from "../url";
import { fetchPublicImage } from "../security/safe-fetch";
import { AppError } from "../security/errors";
import { parseHtmlDeadline, unknownDeadline, type Deadline } from "./deadline";
import { recognizePostingImages } from "./ocr-runtime";
import type { OcrDocument, OcrInput, OcrLine } from "./ocr-types";
export interface PostingPage { body: string | Buffer; url: string; charset?: string }
function documentOf(page: PostingPage): CheerioAPI {
  return typeof page.body === "string" ? load(page.body) : loadBuffer(page.body, { encoding: { defaultEncoding: "utf-8", ...(page.charset ? { transportLayerEncodingLabel: page.charset } : {}) } });
}
export function collectPostingImages(page: PostingPage): string[] {
  const doc = documentOf(page);
  doc("script,style,nav,footer,aside,[hidden],[aria-hidden='true']").remove();
  const specific = doc("main,article,[role='main'],#templwrap_v3,.view-container,.job-detail,.recruit-detail").first();
  const root = specific.length ? specific : doc("body");
  const candidates: { url: string; score: number; index: number; og: boolean }[] = [];
  root.find("img").each((index, element) => {
    const image = doc(element);
    const description = `${image.attr("alt") ?? ""} ${image.attr("title") ?? ""}`;
    const source = image.attr("data-src") || image.attr("data-original") || image.attr("data-lazy-src") || image.attr("src") || image.attr("srcset")?.split(",")[0].trim().split(/\s/)[0];
    if (!source || /로고|logo|copyright|icon|tracker|tracking|spacer|(?:^|\/)top[12]\.|_off\.|_on\./i.test(`${description} ${source}`)) return;
    if (image.attr("width") && Number(image.attr("width")) < 250) return;
    if (image.attr("height") && Number(image.attr("height")) < 160) return;
    try {
      const url = validatedSourceUrl(new URL(source, page.url).href);
      const score = (/공고|모집|채용|recruit|posting|notice/i.test(description) ? 40 : 0)
        + (/jobpost|recruit|hire|notice/i.test(url) ? 15 : 0) + (specific.length ? 10 : 0);
      candidates.push({ url, score, index, og: /^og image$/i.test(description.trim()) });
    } catch { /* Ignore data:, javascript:, credentials and malformed image links. */ }
  });
  return [...new Set(candidates.filter(image => !image.og || !candidates.some(other => other.score >= 40)).sort((a, b) => b.score - a.score || a.index - b.index).map(image => image.url))].slice(0, 3);
}
function pageContext(page: PostingPage) {
  const doc = documentOf(page);
  const title = (doc('meta[property="og:title"]').attr("content") || doc("title").text()).replace(/\s+/g, " ").trim();
  doc("script,style,nav,footer,aside,[hidden],[aria-hidden='true']").remove();
  const main = doc("main,[role='main'],#templwrap_v3").first();
  const root = main.length ? main : doc("body");
  root.find("br").replaceWith("\n");
  root.find("p,div,li,dt,dd,tr,h1,h2,h3,h4,section,article").prepend("\n").append("\n");
  return { title, text: root.text().slice(0, 250000) };
}
export function reliableOcrLines(documents: OcrDocument[]): OcrLine[] {
  return documents.flatMap(document => document.lines).filter(line => line.confidence >= 65);
}
export function ocrContextYear(documents: OcrDocument[]): number | undefined {
  const years = documents.flatMap(document => document.lines)
    .filter(line => line.numericConfidence >= 85)
    .flatMap(line => [...line.text.matchAll(/(?:^|[^\d])((?:19|20|21)\d{2})\s*년/g)].map(match => Number(match[1])));
  if (!years.length || new Set(years.map(year => Math.floor(year / 100))).size !== 1) return undefined;
  return years[0]; // Supplies an explicitly printed century; never the current year.
}
function sameDeadline(a: Deadline, b: Deadline) {
  return a.status === b.status && a.date === b.date && (!a.time || !b.time || a.time === b.time);
}
export function mergeOcrResult(page: PostingPage, base: AnalysisResult, documents: OcrDocument[]): AnalysisResult {
  if (!documents.length) return base;
  const result: AnalysisResult = { ...base, draft: { ...base.draft }, sources: { ...base.sources }, warnings: [...base.warnings], method: "ocr" };
  const lines = reliableOcrLines(documents);
  const text = [...new Set(lines.map(line => line.text.replace(/\s+/g, " ").trim()))].join("\n");
  const numericText = [...new Set(lines.filter(line => line.numericConfidence >= 80).map(line => line.text))].join("\n");
  const context = pageContext(page);
  const compact = (value: string) => value.replace(/\s/g, "").toLowerCase();
  const companyCandidate = context.title.replace(/\s*(?:채용정보|채용안내|인재영입|인재채용|채용공고)\s*$/, "").trim();
  if (!result.draft.company && companyCandidate && companyCandidate !== context.title && companyCandidate.length <= 100
      && !/인크루트|incruit|잡코리아|사람인|원티드|리멤버/i.test(companyCandidate)) {
    const hangul = companyCandidate.replace(/[^가-힣]/g, "");
    if (compact(text).includes(compact(companyCandidate)) || (hangul.length >= 3 && compact(text).includes(hangul))) {
      result.draft.company = companyCandidate; result.sources.company = "ocr";
    }
  }
  if (!result.draft.company) {
    const matches = lines.flatMap(line => { const match = line.text.match(/^(?:기업명|회사명|채용기업)\s*[:：]\s*(.{2,100})$/); return match ? [match[1].trim()] : []; });
    if (new Set(matches).size === 1) { result.draft.company = matches[0]; result.sources.company = "ocr"; }
  }
  const poorTitle = !result.draft.position || /^(?:.{1,100}\s*)?(?:채용정보|채용안내|인재영입|채용공고)$/.test(result.draft.position);
  if (poorTitle && result.sources.position !== "json-ld") {
    const candidates = lines.filter(line => line.confidence >= 75 && /(?:채용|모집)\s*공고\s*$/.test(line.text))
      .map(line => line.text.replace(/(?:채용|모집)\s*공고\s*$/, "").trim())
      .map(value => result.draft.company && value.startsWith(result.draft.company) ? value.slice(result.draft.company.length).trim() : value)
      .filter(value => value.length >= 3 && value.length <= 240 && !/^(?:\d{4}년|채용|모집)$/.test(value));
    const unique = [...new Map(candidates.map(candidate => [compact(candidate), candidate])).values()];
    if (unique.length === 1) { result.draft.position = unique[0]; result.sources.position = "ocr"; }
    else { result.draft.position = ""; result.sources.position = null; }
  }
  const contextYear = ocrContextYear(documents);
  // Only verified site-specific local-time conventions permit unzoned wall-clock times.
  const options = { contextYear, ...(new URL(page.url).hostname === "ibk1.incruit.com" ? { timeZone: "Asia/Seoul" as const } : {}) };
  const htmlDeadline = parseHtmlDeadline(context.text, options);
  const imageDeadline = parseHtmlDeadline(numericText, options);
  const existing: Deadline = { date: base.draft.deadlineDate, time: base.draft.deadlineTime, status: base.draft.deadlineStatus };
  const known = [existing, htmlDeadline, imageDeadline].filter(deadline => deadline.status !== "unknown");
  const conflict = known.some(deadline => !sameDeadline(deadline, known[0]))
    || [htmlDeadline, imageDeadline].some(deadline => deadline.warning && /서로 다른|함께 발견/.test(deadline.warning))
    || base.warnings.some(warning => /서로 다른|다릅니다|여러 채용 공고/.test(warning));
  let deadline = unknownDeadline();
  if (conflict) result.warnings.push("이미지와 본문의 마감 정보가 다르거나 모호합니다. 원본을 확인해 직접 입력해 주세요.");
  else if (known.length) deadline = { ...known[0], time: known.find(value => value.time)?.time ?? null };
  if (deadline.status !== "unknown") {
    result.draft.deadlineDate = deadline.date; result.draft.deadlineTime = deadline.time; result.draft.deadlineStatus = deadline.status;
    if (existing.status === "unknown" || (!existing.time && deadline.time)) result.sources.deadline = "ocr";
  } else if (conflict) {
    result.draft.deadlineDate = null; result.draft.deadlineTime = null; result.draft.deadlineStatus = "unknown"; result.sources.deadline = null;
  }
  const evidence: OcrEvidence[] = documents.map(document => ({ imageUrl: document.imageUrl,
    text: document.lines.map(line => line.text).join("\n").slice(0, 1400), confidence: document.confidence }));
  result.evidence = evidence;
  result.warnings = result.warnings.filter(warning => {
    if (result.draft.company && /기업명을 찾지 못/.test(warning)) return false;
    if (result.draft.position && /직무를 찾지 못|직무명을 페이지 제목/.test(warning)) return false;
    if (result.draft.deadlineStatus !== "unknown" && /명확한 마감 정보를 찾지 못/.test(warning)) return false;
    if (result.draft.deadlineTime && /마감 시간은 자동|시간대 표시가 없어/.test(warning)) return false;
    return true;
  });
  result.warnings.push("이미지에서 읽은 정보가 포함되어 있습니다. 원본 이미지와 비교한 뒤 저장해 주세요.");
  if (documents.some(document => document.truncated)) result.warnings.push("긴 이미지의 일부만 분석했습니다. 나머지 내용은 원본에서 확인해 주세요.");
  if (!result.draft.company) result.warnings.push("이미지에서도 기업명을 확정하지 못했습니다. 직접 입력해 주세요.");
  if (!result.draft.position) result.warnings.push("이미지에서도 직무를 확정하지 못했습니다. 직접 입력해 주세요.");
  result.warnings = [...new Set(result.warnings)];
  return result;
}
export async function enrichWithOcr(page: PostingPage, base: AnalysisResult, outerSignal?: AbortSignal): Promise<AnalysisResult> {
  if ((base.draft.company && base.draft.position && base.draft.deadlineStatus !== "unknown")
      || base.warnings.some(warning => /여러 채용 공고/.test(warning))) return base;
  const candidates = collectPostingImages(page);
  if (!candidates.length) return base;
  const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(outerSignal ? [outerSignal] : [])]);
  const images: OcrInput[] = [];
  const warnings: string[] = [];
  for (const candidate of candidates) {
    try { const image = await fetchPublicImage(candidate, AbortSignal.any([signal, AbortSignal.timeout(8_000)])); images.push({ url: image.url, body: image.body }); }
    catch (error) { warnings.push(error instanceof AppError ? error.message : "공고 이미지를 가져오지 못했습니다."); }
    if (signal.aborted) break;
  }
  try {
    const documents = images.length ? await recognizePostingImages(images, signal) : [];
    const result = mergeOcrResult(page, base, documents);
    if (!documents.length) warnings.push("이미지에서 신뢰할 수 있는 정보를 읽지 못했습니다. 원본을 확인하거나 직접 입력해 주세요.");
    return { ...result, warnings: [...new Set([...result.warnings, ...warnings])] };
  } catch (error) {
    return { ...base, warnings: [...new Set([...base.warnings, ...warnings, error instanceof AppError ? error.message : "이미지를 읽지 못했습니다. 직접 입력해 주세요."])] };
  }
}
