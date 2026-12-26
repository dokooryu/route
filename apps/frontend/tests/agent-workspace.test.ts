import { describe, expect, it } from "vitest";
import { publicPostingText, publisherIdentity, relatedJobLinks } from "@/lib/extraction/extract";

describe("public JD capture", () => {
  it("uses structured description and preserves evidence lines", () => {
    const description = "<h2>지원 자격</h2><p>필수: Python으로 실제 서비스를 개발한 프로젝트 경험</p><p>우대: 분산 시스템 또는 모니터링 운영 경험을 갖춘 분</p>";
    const title = "Python 서비스 개발";
    const html = `<script type="application/ld+json">${JSON.stringify({"@type":"JobPosting",title,description})}</script>
      <main>로그인 메뉴 및 저작권 문구</main>`;
    const body = publicPostingText(Buffer.from(html));
    expect(body).toContain(title + "\n");
    expect(body).toContain("지원 자격\n필수:");
    expect(body).not.toContain("로그인");
  });

  it("leaves application shells and ambiguous job lists unresolved", () => {
    expect(publicPostingText(Buffer.from("<main>지원하기 버튼과 메뉴, 실제 공고 원문 없음</main>"))).toBeNull();
    const data = JSON.stringify([{"@type":"JobPosting"},{"@type":"JobPosting"}]);
    expect(publicPostingText(Buffer.from(`<script type="application/ld+json">${data}</script>`))).toBeNull();
  });

  it("extracts one stable public candidate link per role without following page fragments", () => {
    const html = `<a href="/positions/123#jd">세부 직무</a><a href="/positions/123#team">직무 설명</a>
      <a href="#here">현재 공고</a><a href="mailto:team@example.com">공고 문의</a>
      <a href="/terms">약관</a>`;
    const [link] = relatedJobLinks(Buffer.from(html), "https://example.com/posting#roles");
    expect(link.url).toBe("https://example.com/positions/123");
    expect(link.linked_from_url).toBe("https://example.com/posting");
    expect(link.title).toBe("세부 직무 | 직무 설명");
  });

  it("accepts a structured publisher identity only on the captured site's own host", () => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org", "@type": "Organization", name: "First Employer", url: "https://www.first.example/"
    })}</script>`;
    expect(publisherIdentity(Buffer.from(html), "https://first.example/careers")).toEqual({
      name: "First Employer", url: "https://www.first.example/", source: "json-ld-organization"
    });
    const forged = html.replace("https://www.first.example/", "https://other.example/");
    expect(publisherIdentity(Buffer.from(forged), "https://first.example/careers")).toBeNull();
    const jobOnly = `<script type="application/ld+json">${JSON.stringify({
      "@type": "JobPosting", hiringOrganization: { "@type": "Organization", name: "First Employer" }
    })}</script>`;
    expect(publisherIdentity(Buffer.from(jobOnly), "https://platform.example/jobs/42")).toBeNull();
  });

  it("uses publisher site metadata as identity evidence when structured data is absent", () => {
    const html = '<meta property="og:site_name" content="First Employer">';
    expect(publisherIdentity(Buffer.from(html), "https://first.example/careers")).toEqual({
      name: "First Employer", url: "https://first.example/careers", source: "site-metadata"
    });
  });

  it("finds generic join and opportunity links on unfamiliar employer pages", () => {
    const links = relatedJobLinks(Buffer.from(
      '<a href="/openings/42">Join our team</a><a href="/opportunities">View opportunities</a>'
    ), "https://first.example/");
    expect(links.map(link => link.url)).toEqual([
      "https://first.example/openings/42", "https://first.example/opportunities"
    ]);
  });
});
