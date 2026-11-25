import { describe, expect, it } from "vitest";
import { extractJob } from "@/lib/extraction/extract";
import { parseHtmlDeadline, parseStructuredDeadline } from "@/lib/extraction/deadline";
const source = "https://careers.example.com/jobs/123";
const posting = (values: Record<string, unknown> = {}) => ({ "@type": "JobPosting", title: "Backend Engineer", hiringOrganization: { name: "테스트 기업" }, ...values });
const json = (value: unknown) => `<script type="application/ld+json">${JSON.stringify(value).replace(/</g, "\\u003c")}</script>`;
describe("structured deadlines", () => {
  it("keeps missing time null", () => expect(parseStructuredDeadline("2026-11-30")).toMatchObject({ date: "2026-11-30", time: null, status: "scheduled" }));
  it("converts UTC to Seoul including date rollover", () => expect(parseStructuredDeadline("2026-11-30T23:30:00Z")).toMatchObject({ date: "2026-12-01", time: "08:30" }));
  it("preserves explicit Seoul time", () => expect(parseStructuredDeadline("2026-11-30T23:59:00+09:00")).toMatchObject({ date: "2026-11-30", time: "23:59" }));
  it("does not infer the timezone of an unzoned time", () => expect(parseStructuredDeadline("2026-11-30T18:00")).toMatchObject({ date: "2026-11-30", time: null, warning: expect.any(String) }));
  it.each(["2026-02-30", "2026-11-30T25:90:00Z", "2026-11-30T18:00:99Z", "11/30", "D-7", "2026년 11월 말"])("rejects ambiguous or invalid deadline %s", value => expect(parseStructuredDeadline(value).status).toBe("unknown"));
  it("does not turn an absent validThrough into rolling hiring", () => expect(parseStructuredDeadline(undefined).status).toBe("unknown"));
});
describe("HTML deadlines", () => {
  it("uses the end of a labeled range, not the posting date", () => expect(parseHtmlDeadline("게시일 2026.10.01\n접수기간 2026.11.01 ~ 2026.11.30")).toMatchObject({ date: "2026-11-30", time: null }));
  it("supports Korean dates and explicit Korean timezone", () => expect(parseHtmlDeadline("지원 마감일: 2026년 11월 30일 오후 6:30 KST")).toMatchObject({ date: "2026-11-30", time: "18:30" }));
  it("does not assume HTML time is Korean time", () => expect(parseHtmlDeadline("마감일 2026.11.30 18:30")).toMatchObject({ date: "2026-11-30", time: null, warning: expect.any(String) }));
  it("does not infer a year", () => expect(parseHtmlDeadline("마감일 11/30").status).toBe("unknown"));
  it("rejects conflicting dates", () => expect(parseHtmlDeadline("마감일 2026.11.30\n마감일 2026.12.01").status).toBe("unknown"));
  it("requires explicit rolling hiring text", () => expect(parseHtmlDeadline("채용 시 마감")).toMatchObject({ date: null, time: null, status: "rolling" }));
  it("does not interpret the datePosted as a deadline", () => expect(parseHtmlDeadline("게시일 2026.11.30").status).toBe("unknown"));
});
describe("job extraction", () => {
  it("prefers JobPosting over generic metadata", () => {
    const result = extractJob(`<meta property="og:title" content="잘못된 제목">${json(posting({ validThrough: "2026-11-30" }))}`, source);
    expect(result).toMatchObject({ method: "json-ld", draft: { company: "테스트 기업", position: "Backend Engineer", deadlineDate: "2026-11-30", deadlineTime: null }, sources: { company: "json-ld" } });
  });
  it("supports graphs, arrays and type arrays", () => {
    const result = extractJob(json({ "@graph": [{ "@type": "WebSite" }, [posting({ "@type": ["Thing", "JobPosting"] })]] }), source);
    expect(result.draft.company).toBe("테스트 기업");
  });
  it("falls back after malformed JSON-LD", () => {
    const result = extractJob('<script type="application/ld+json">broken</script><title>개발자 | 기업</title><main><h1>개발자</h1><p>마감일 2026.11.30</p></main>', source);
    expect(result).toMatchObject({ method: "html", draft: { position: "개발자", company: "기업", deadlineDate: "2026-11-30" } });
  });
  it("does not pick an arbitrary JobPosting", () => {
    expect(extractJob(json([posting(), posting({ title: "Other job" })]), source).draft.company).toBe("");
  });
  it("selects the matching posting URL", () => {
    expect(extractJob(json([posting({ title: "Other", url: "/jobs/999" }), posting({ title: "Correct", url: source })]), source).draft.position).toBe("Correct");
  });
  it("uses explicit rolling text when validThrough is absent", () => {
    expect(extractJob(`${json(posting())}<main>채용 시 마감</main>`, source).draft).toMatchObject({ deadlineStatus: "rolling", deadlineDate: null, deadlineTime: null });
  });
  it("leaves dates unknown if structured and visible deadlines conflict", () => {
    const result = extractJob(`${json(posting({ validThrough: "2026-11-30" }))}<main><p>마감일 2026.12.01</p></main>`, source);
    expect(result.draft.deadlineStatus).toBe("unknown"); expect(result.warnings.join()).toContain("다릅니다");
  });
  it("does not use the recruiting platform name as a company", () => {
    expect(extractJob('<meta property="og:site_name" content="원티드"><main><h1>개발자</h1></main>', source).draft.company).toBe("");
  });
  it("excludes navigation and hidden dates", () => {
    expect(extractJob('<main><h1>개발자</h1><div hidden>마감일 2026.11.30</div><nav>마감일 2026.12.01</nav></main>', source).draft.deadlineStatus).toBe("unknown");
  });
  it("returns text without executable markup", () => {
    expect(extractJob(json(posting({ title: '<img src=x onerror="alert(1)">Engineer<script>alert(2)</script>' })), source).draft.position).toBe("Engineer");
  });
  it("reports login pages instead of pretending extraction succeeded", () => {
    expect(() => extractJob('<title>로그인</title><main><input type="password"></main>', source)).toThrow("로그인");
  });
  it("honors declared HTML encoding", () => {
    expect(extractJob(Buffer.from('<meta charset="utf-8"><h1>프론트엔드 개발자</h1>'), source).draft.position).toBe("프론트엔드 개발자");
  });
});

it("corroborates an explicit Job Title label before separating employer metadata", () => {
  const result = extractJob('<meta property="og:title" content="Job: Engineer at Scale at Example Company"><main><h1>Engineer at Scale Example Company Remote</h1><h2>Job Title</h2>Engineer at Scale<p>Posted 11 September 2026</p></main>', source);
  expect(result.draft).toMatchObject({ company: "Example Company", position: "Engineer at Scale", deadlineStatus: "unknown" });
});
it("does not treat a descriptive mention of company-name errors as an employer label", () => {
  const result = extractJob('<title>IBK기업은행 채용정보</title><main><p>기업명 오류, 표절, 반복·부족한 답변, 블라인드 저촉여부 등</p></main>', source);
  expect(result.draft.company).toBe("");
});
it("still reads an explicit company label", () => {
  expect(extractJob('<main><p>기업명: 올바른 회사</p><h1>개발자</h1></main>', source).draft.company).toBe("올바른 회사");
});