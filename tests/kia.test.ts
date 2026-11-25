import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetchJobPage: vi.fn(), fetchPublicJson: vi.fn() }));
vi.mock("@/lib/security/safe-fetch", () => mocks);
import { analyzeJobUrl } from "@/lib/extraction/analyze";
import { assertKiaPublic, extractKiaJob, kiaEndpoints } from "@/lib/extraction/kia";
import { AppError } from "@/lib/security/errors";
const source = "https://career.kia.com/apply/applyView.kc?recuYy=2026&recuType=N3&recuCls=21";
const endpoints = kiaEndpoints(source)!;
const title = "[26년 하반기 전환형 인턴] 국내사업 - 판매/마케팅/상품/경영지원/서비스기술";
const publicCheck = (flag: unknown = "N") => ({ status: 200, data: { applySecret: { recuNoticeSecretYn: flag } } });
const info = (changes: Record<string, unknown> = {}) => ({ recuYy: "2026", recuType: "N3", recuCls: 21,
  recuNoticeNm: title, recuNoticeSecretYn: "N", secretLoginYn: "N", appDispPeriodShowYn: "Y",
  applyStartDt: "20261023", applyStartTm: "1100", applyEndDt: "20261104", applyEndTm: "1100",
  appDispEdDt: "20261104", appDispEdTm: "1100", ...changes });
const details = (changes: Record<string, unknown> = {}) => ({ status: 200, data: { applyInfo: info(changes) } });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.fetchJobPage.mockResolvedValue({ url: source, body: Buffer.from('<title>기아 탤런트 라운지</title><main><h2></h2></main>') });
  mocks.fetchPublicJson.mockImplementation(async (url: string) => {
    if (url === endpoints.visibilityUrl) return { url, data: publicCheck() };
    if (url === endpoints.detailUrl) return { url, data: details() };
    throw new Error("Unexpected URL");
  });
});
describe("Kia source identifiers", () => {
  it("builds only the observed official public endpoints", () => {
    expect(endpoints.visibilityUrl).toBe("https://career.kia.com/api/rec/AP-KM-FO-02900?hgrCd=2&lang=ko&recuYy=2026&recuType=N3&recuCls=21");
    expect(endpoints.detailUrl).toContain("/api/rec/AP-KM-FO-02800?");
  });
  it("preserves different valid job identifiers", () => expect(kiaEndpoints(source.replace("recuCls=21", "recuCls=22"))!.detailUrl).toContain("recuCls=22"));
  it("supports the public English path without changing origin", () => expect(kiaEndpoints(source.replace("/apply/", "/eng/apply/"))!.detailUrl).toContain("lang=en"));
  it.each(["https://career.kia.com.evil.example/apply/applyView.kc", "https://other.example.com/apply/applyView.kc", "https://career.kia.com/signin/signin.kc"])("ignores unrelated host/path %s", url => expect(kiaEndpoints(url)).toBeNull());
  it.each([source + "&recuCls=22", source.replace("&recuCls=21", ""), source.replace("recuCls=21", "recuCls=0"), source.replace("recuCls=21", "recuCls=../admin"), source.replace("recuYy=2026", "recuYy=26"), source.replace("recuType=N3", "recuType=N3%2Fprivate")])("rejects malformed or ambiguous identifiers %s", url => expect(() => kiaEndpoints(url)).toThrow());
});
describe("Kia public visibility and access restrictions", () => {
  it("accepts only an explicit public result", () => expect(() => assertKiaPublic(publicCheck())).not.toThrow());
  it("blocks private/password postings", () => expect(() => assertKiaPublic(publicCheck("Y"))).toThrow("비공개"));
  it.each([null, "", "unknown"])("does not treat an unknown flag as public: %s", flag => expect(() => assertKiaPublic(publicCheck(flag))).toThrow("공개된"));
  it("requires a successful API envelope", () => expect(() => assertKiaPublic({ status: 500, data: { applySecret: { recuNoticeSecretYn: "N" } } })).toThrow("정상적으로"));
  it("rejects API-level access restrictions even with HTTP 200", () => expect(() => assertKiaPublic({ status: 403, data: {} })).toThrow("접근"));
});
describe("Kia application deadline extraction", () => {
  it("extracts the exact supplied posting and Seoul application deadline", () => {
    expect(extractKiaJob(details(), source)).toMatchObject({ method: "site-api", draft: { company: "기아", position: title,
      deadlineStatus: "scheduled", deadlineDate: "2026-11-04", deadlineTime: "11:00", sourceUrl: source }, sources: { deadline: "site-api" } });
  });
  it("prefers application end over a different display-period end", () => expect(extractKiaJob(details({ appDispEdDt: "20261231", appDispEdTm: "2359" }), source).draft).toMatchObject({ deadlineDate: "2026-11-04", deadlineTime: "11:00" }));
  it("never substitutes display end for a missing application end", () => expect(extractKiaJob(details({ applyEndDt: null }), source).draft).toMatchObject({ deadlineStatus: "unknown", deadlineDate: null, deadlineTime: null }));
  it("keeps an unspecified time null", () => expect(extractKiaJob(details({ applyEndTm: null, appDispEdTm: "2359" }), source).draft).toMatchObject({ deadlineDate: "2026-11-04", deadlineTime: null }));
  it("keeps explicit midnight", () => expect(extractKiaJob(details({ applyEndTm: "0000" }), source).draft.deadlineTime).toBe("00:00"));
  it("rejects invalid calendar dates without JS date rollover", () => expect(extractKiaJob(details({ applyEndDt: "20260230" }), source).draft.deadlineStatus).toBe("unknown"));
  it("does not guess an invalid time", () => expect(extractKiaJob(details({ applyEndTm: "2460" }), source).draft.deadlineTime).toBeNull());
  it("respects the source site's hidden period", () => expect(extractKiaJob(details({ appDispPeriodShowYn: "N" }), source).draft.deadlineStatus).toBe("unknown"));
  it("does not interpret generic rolling-hiring boilerplate as the posting status", () => expect(extractKiaJob(details({ etc: "상시 채용 특성상 전형 일정이 변동될 수 있습니다." }), source).draft.deadlineStatus).toBe("scheduled"));
  it.each([{ recuYy: "2025" }, { recuType: "N5" }, { recuCls: 22 }])("rejects another posting's identity %j", changes => expect(() => extractKiaJob(details(changes), source)).toThrow("일치"));
  it.each([{ recuNoticeSecretYn: "Y" }, { secretLoginYn: "Y" }])("blocks a private detail response %j", changes => expect(() => extractKiaJob(details(changes), source)).toThrow("비공개"));
  it("requires a real title", () => expect(() => extractKiaJob(details({ recuNoticeNm: "" }), source)).toThrow("공고명"));
  it("returns title text without scripts", () => expect(extractKiaJob(details({ recuNoticeNm: '<img src=x onerror="alert(1)">인턴<script>alert(2)</script>' }), source).draft.position).toBe("인턴"));
});
describe("Kia analysis integration", () => {
  it("checks public status before details using the same bounded signal", async () => {
    expect((await analyzeJobUrl(source)).draft).toMatchObject({ company: "기아", deadlineDate: "2026-11-04", deadlineTime: "11:00" });
    expect(mocks.fetchPublicJson.mock.calls.map(call => call[0])).toEqual([endpoints.visibilityUrl, endpoints.detailUrl]);
    expect(mocks.fetchPublicJson.mock.calls[0][1]).toBe(mocks.fetchPublicJson.mock.calls[1][1]);
    expect(mocks.fetchPublicJson.mock.calls[0][1]).toBe(mocks.fetchJobPage.mock.calls[0][1]);
  });
  it("does not fetch details after a private check", async () => {
    mocks.fetchPublicJson.mockResolvedValueOnce({ url: endpoints.visibilityUrl, data: publicCheck("Y") });
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "ACCESS_RESTRICTED" });
    expect(mocks.fetchPublicJson).toHaveBeenCalledTimes(1);
  });
  it("does not fetch details after an indeterminate public check", async () => {
    mocks.fetchPublicJson.mockResolvedValueOnce({ url: endpoints.visibilityUrl, data: publicCheck(null) });
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "PUBLIC_STATUS_UNKNOWN" });
    expect(mocks.fetchPublicJson).toHaveBeenCalledTimes(1);
  });
  it("propagates access errors rather than using the empty page shell", async () => {
    mocks.fetchPublicJson.mockRejectedValueOnce(new AppError("ACCESS_RESTRICTED", "HTTP 429"));
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "ACCESS_RESTRICTED" });
    expect(mocks.fetchPublicJson).toHaveBeenCalledTimes(1);
  });
  it("rejects an unexpected visibility redirect", async () => {
    mocks.fetchPublicJson.mockResolvedValueOnce({ url: "https://other.example.com/api", data: publicCheck() });
    await expect(analyzeJobUrl(source)).rejects.toMatchObject({ code: "INVALID_SOURCE_DATA" });
    expect(mocks.fetchPublicJson).toHaveBeenCalledTimes(1);
  });
  it("preserves complete JSON-LD priority after verifying public status", async () => {
    mocks.fetchJobPage.mockResolvedValue({ url: source, body: Buffer.from('<script type="application/ld+json">{"@type":"JobPosting","title":"인턴","hiringOrganization":{"name":"기아"},"validThrough":"2026-11-04T11:00:00+09:00"}</script>') });
    expect((await analyzeJobUrl(source)).method).toBe("json-ld");
    expect(mocks.fetchPublicJson).toHaveBeenCalledTimes(1);
  });
});
