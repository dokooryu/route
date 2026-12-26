import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetchJobPage: vi.fn(), fetchPublicJson: vi.fn() }));
vi.mock("@/lib/security/safe-fetch", () => mocks);
import { analyzeJobUrl } from "@/lib/extraction/analyze";
import { extractKakaobankJob, kakaobankEndpoint } from "@/lib/extraction/kakaobank";
import { AppError } from "@/lib/security/errors";
const source = "https://recruit.kakaobank.com/jobs/269180";
const endpoint = "https://recruit.kakaobank.com/api/recruits/269180";
// Minimal captured shape: the real initial page has an empty title and a current-time placeholder.
const shell = '<title>카카오뱅크 인재영입</title><div class="view-title-area"><h1></h1><div class="info-bx"><span></span><span>~ 2026.10.30 (12:05)</span></div></div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"id":"269180"}},"page":"/jobs/[id]"}</script>';
const data = () => ({ recruitNoticeSn: 269180, recruitNoticeName: "인증 플랫폼 기획 담당자 (채용연계형 인턴)",
  receiveStartDatetime: "2026-10-15 16:00:00", receiveEndDatetime: "2026-11-02 23:59:59", recruitClassName: "Service & Biz" });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchJobPage.mockResolvedValue({ url: source, body: Buffer.from(shell) });
  mocks.fetchPublicJson.mockResolvedValue({ url: endpoint, data: data() });
});
describe("KakaoBank public posting data", () => {
  it("extracts the actual supplied posting and explicit Seoul deadline", () => {
    expect(extractKakaobankJob(data(), source)).toMatchObject({ method: "site-api", sources: { deadline: "site-api" },
      draft: { company: "카카오뱅크", position: "인증 플랫폼 기획 담당자 (채용연계형 인턴)", deadlineDate: "2026-11-02", deadlineTime: "23:59", deadlineStatus: "scheduled", sourceUrl: source } });
  });
  it("uses the end datetime instead of the start datetime", () => expect(extractKakaobankJob(data(), source).draft.deadlineDate).not.toBe("2026-10-15"));
  it("keeps date-only deadlines without a time", () => expect(extractKakaobankJob({ ...data(), receiveEndDatetime: "2026-11-02" }, source).draft).toMatchObject({ deadlineDate: "2026-11-02", deadlineTime: null }));
  it("does not turn a missing deadline into rolling hiring", () => expect(extractKakaobankJob({ ...data(), receiveEndDatetime: null }, source).draft).toMatchObject({ deadlineStatus: "unknown", deadlineDate: null, deadlineTime: null }));
  it("requires an explicit rolling category", () => expect(extractKakaobankJob({ ...data(), receiveEndDatetime: null, recruitClassName: "상시채용" }, source).draft.deadlineStatus).toBe("rolling"));
  it.each(["2026-02-30 23:59:59", "2026-11-02 25:00:00", "9999-12-31 23:59:59"])("does not guess an invalid deadline %s", deadline => expect(extractKakaobankJob({ ...data(), receiveEndDatetime: deadline }, source).draft.deadlineStatus).toBe("unknown"));
  it("rejects a response for another posting", () => expect(() => extractKakaobankJob({ ...data(), recruitNoticeSn: 99999 }, source)).toThrow("일치"));
  it("requires a real job title", () => expect(() => extractKakaobankJob({ ...data(), recruitNoticeName: "" }, source)).toThrow("직무명"));
  it("removes executable HTML from the returned title", () => expect(extractKakaobankJob({ ...data(), recruitNoticeName: '<img src=x onerror="alert(1)">기획 담당자<script>alert(2)</script>' }, source).draft.position).toBe("기획 담당자"));
  it("only constructs endpoints for the exact official origin and numeric job paths", () => {
    expect(kakaobankEndpoint(source)).toBe(endpoint);
    expect(kakaobankEndpoint("https://recruit.kakaobank.com/jobs/123/")).toBe("https://recruit.kakaobank.com/api/recruits/123");
    for (const url of ["https://recruit.kakaobank.com.evil.example/jobs/269180", "https://other.example.com/jobs/269180", "https://recruit.kakaobank.com/jobs/../../internal", "https://recruit.kakaobank.com/jobs/not-an-id"]) expect(kakaobankEndpoint(url)).toBeNull();
  });
});
describe("public data analysis integration", () => {
  it("reads public data instead of the current-time placeholder in initial HTML", async () => {
    const result = await analyzeJobUrl(source);
    expect(result.draft).toMatchObject({ deadlineDate: "2026-11-02", deadlineTime: "23:59" });
    expect(result.draft.deadlineDate).not.toBe("2026-10-30");
    expect(mocks.fetchPublicJson).toHaveBeenCalledWith(endpoint, expect.any(AbortSignal));
    expect(mocks.fetchJobPage.mock.calls[0][1]).toBe(mocks.fetchPublicJson.mock.calls[0][1]);
  });
  it("preserves complete JobPosting priority", async () => {
    mocks.fetchJobPage.mockResolvedValue({ url: source, body: Buffer.from('<script type="application/ld+json">{"@type":"JobPosting","title":"담당자","hiringOrganization":{"name":"카카오뱅크"},"validThrough":"2026-11-02T23:59:59+09:00"}</script>') });
    expect((await analyzeJobUrl(source)).method).toBe("json-ld");
    expect(mocks.fetchPublicJson).not.toHaveBeenCalled();
  });
  it("never falls back to the placeholder after an access restriction", async () => {
    mocks.fetchPublicJson.mockRejectedValue(new AppError("ACCESS_RESTRICTED", "공개 데이터 접근 제한", 422));
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "ACCESS_RESTRICTED" });
  });
  it("rejects unexpected data endpoint redirects", async () => {
    mocks.fetchPublicJson.mockResolvedValue({ url: "https://other.example.com/api", data: data() });
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "INVALID_SOURCE_DATA" });
  });
  it("retains the normal HTML pipeline for other websites", async () => {
    mocks.fetchJobPage.mockResolvedValue({ url: "https://example.com/job", body: Buffer.from('<title>개발자 | 기업</title><main><h1>개발자</h1><p>마감일 2026.11.02</p></main>') });
    expect((await analyzeJobUrl("https://example.com/job")).draft.deadlineDate).toBe("2026-11-02");
    expect(mocks.fetchPublicJson).not.toHaveBeenCalled();
  });
});
