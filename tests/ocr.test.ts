import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetchPublicImage: vi.fn(), recognizePostingImages: vi.fn() }));
vi.mock("@/lib/security/safe-fetch", () => ({ fetchPublicImage: mocks.fetchPublicImage }));
vi.mock("@/lib/extraction/ocr-runtime", () => ({ recognizePostingImages: mocks.recognizePostingImages }));
import { collectPostingImages, enrichWithOcr, mergeOcrResult, ocrContextYear } from "@/lib/extraction/ocr";
import { emptyDraft, type AnalysisResult } from "@/lib/model";
import { AppError } from "@/lib/security/errors";
import type { OcrDocument, OcrLine } from "@/lib/extraction/ocr-types";
const source = "https://ibk1.incruit.com/hire/viewhire.asp?projectid=114";
const base = (url = source): AnalysisResult => ({ draft: { ...emptyDraft(url), position: "IBK기업은행 채용정보" }, method: "html", sources: { company: null, position: "metadata", deadline: null }, warnings: ["기업명을 찾지 못했습니다.", "명확한 마감 정보를 찾지 못했습니다."] });
const line = (text: string, confidence = 95, numericConfidence = 95): OcrLine => ({ text, confidence, numericConfidence });
const document = (lines: OcrLine[]): OcrDocument => ({ imageUrl: "https://example.com/poster.png", lines, confidence: 90, truncated: false });
const page = { url: source, body: '<title>IBK기업은행 채용정보</title><main><img src="https://example.com/poster.png" alt="채용공고"><p>채용공고 게시 및 서류접수 : ’26. 10. 27.(화) ∼ 11. 16.(월) 10시</p></main>' };
beforeEach(() => { vi.clearAllMocks(); });
describe("image discovery", () => {
  it("resolves and deduplicates posting images and excludes logos/navigation", () => {
    const images = collectPostingImages({ url: "https://example.com/jobs/1", body: '<nav><img src="/nav.png"></nav><main><img alt="로고" src="/logo.png"><img data-src="../poster.png?key=a%20b" alt="채용 공고"><img src="../poster.png?key=a%20b"><img src="javascript:alert(1)"><img width="1" src="/tracking.png"></main>' });
    expect(images).toEqual(["https://example.com/poster.png?key=a%20b"]);
  });
  it("bounds candidate count", () => expect(collectPostingImages({ url: source, body: `<main>${Array.from({ length: 10 }, (_, i) => `<img src="https://example.com/poster${i}.png">`).join("")}</main>` })).toHaveLength(3));
  it("avoids OCRing a duplicate OG thumbnail when an explicit posting image exists", () => {
    expect(collectPostingImages({ url: source, body: '<main><img src="/poster.png" alt="채용공고"><img src="/og.png" alt="OG image"></main>' })).toEqual(["https://ibk1.incruit.com/poster.png"]);
  });
});
describe("OCR results are corroborated and reviewed", () => {
  it("combines the actual IBK poster title and shortened HTML date without confusing program year and application year", () => {
    const records = [document([line("181<기업은행", 78, 23), line("2027년 동계 Ee lBK", 48, 92), line("체험형 청년인턴 채용공고", 93)])];
    expect(mergeOcrResult(page, base(), records)).toMatchObject({ method: "ocr", draft: { company: "IBK기업은행", position: "체험형 청년인턴", deadlineDate: "2026-11-16", deadlineTime: "10:00", deadlineStatus: "scheduled" }, evidence: [{ imageUrl: expect.any(String) }] });
  });
  it("extracts from an image-only page and labels OCR provenance", () => {
    const url = "https://example.com/jobs/1";
    const records = [document([line("기업명: Example Ltd"), line("Backend Engineer 채용공고"), line("지원 마감: 2026.11.16 18:00 KST")])];
    const result = mergeOcrResult({ url, body: '<title>채용정보</title><img src="/poster.png">' }, { ...base(url), draft: emptyDraft(url) }, records);
    expect(result).toMatchObject({ draft: { company: "Example Ltd", position: "Backend Engineer", deadlineDate: "2026-11-16", deadlineTime: "18:00" }, sources: { company: "ocr", position: "ocr", deadline: "ocr" } });
  });
  it("does not auto-fill low-confidence numeric dates", () => {
    const result = mergeOcrResult({ url: "https://example.com/job", body: "" }, base(), [document([line("마감일 2026.11.16 18:00 KST", 94, 30)])]);
    expect(result.draft.deadlineStatus).toBe("unknown");
  });
  it("does not repair OCR characters into date digits", () => {
    const result = mergeOcrResult({ url: "https://example.com/job", body: "" }, base(), [document([line("마감일 2O26.11.16 18:00 KST")])]);
    expect(result.draft.deadlineStatus).toBe("unknown");
  });
  it("does not derive a year from an unreliable year token", () => expect(ocrContextYear([document([line("2027년 동계", 95, 20)])])).toBeUndefined());
  it("does not interpret a five-digit OCR token as a year", () => expect(ocrContextYear([document([line("20274년 동계")])])).toBeUndefined());
  it("retains null time for unzoned generic OCR text", () => {
    const result = mergeOcrResult({ url: "https://example.com/job", body: "" }, base(), [document([line("지원 마감 2026.11.16 18:00")])]);
    expect(result.draft).toMatchObject({ deadlineDate: "2026-11-16", deadlineTime: null });
  });
  it("clears conflicting HTML and image deadlines", () => {
    const old = base(); old.draft.deadlineStatus = "scheduled"; old.draft.deadlineDate = "2026-11-15"; old.sources.deadline = "html";
    const result = mergeOcrResult({ url: source, body: "마감일 2026.11.15" }, old, [document([line("마감일 2026.11.16 18:00 KST")])]);
    expect(result.draft).toMatchObject({ deadlineStatus: "unknown", deadlineDate: null, deadlineTime: null });
    expect(result.warnings.join()).toContain("다르거나");
  });
  it("keeps explicit existing fields when images do not add a deadline", () => {
    const old = base(); old.draft.company = "Existing Company"; old.draft.position = "Existing Role"; old.sources.position = "json-ld";
    expect(mergeOcrResult({ url: source, body: "" }, old, [document([line("Other Role 채용공고")])]).draft).toMatchObject({ company: "Existing Company", position: "Existing Role" });
  });
});
describe("OCR fallback failures", () => {
  it("does not invoke OCR when existing structured/HTML data is complete", async () => {
    const old = base(); old.draft.company = "기업"; old.draft.deadlineStatus = "scheduled"; old.draft.deadlineDate = "2026-11-16";
    expect(await enrichWithOcr(page, old)).toBe(old); expect(mocks.fetchPublicImage).not.toHaveBeenCalled();
  });
  it("keeps manual editing available when image fetching is blocked", async () => {
    mocks.fetchPublicImage.mockRejectedValue(new AppError("UNSAFE_URL", "내부 이미지 주소는 허용되지 않습니다."));
    const result = await enrichWithOcr(page, base());
    expect(result.draft.deadlineStatus).toBe("unknown"); expect(result.warnings.join()).toContain("내부 이미지");
    expect(mocks.recognizePostingImages).not.toHaveBeenCalled();
  });
  it("keeps existing data when OCR fails or is busy", async () => {
    mocks.fetchPublicImage.mockResolvedValue({ url: "https://example.com/poster.png", body: Buffer.from("image") });
    mocks.recognizePostingImages.mockRejectedValue(new AppError("OCR_BUSY", "다른 이미지 공고를 분석 중입니다."));
    const result = await enrichWithOcr(page, base());
    expect(result.warnings.join()).toContain("다른 이미지"); expect(result.draft.deadlineStatus).toBe("unknown");
  });
});
