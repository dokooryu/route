import { load, loadBuffer, type CheerioAPI } from "cheerio";
import { emptyDraft, type AnalysisResult } from "../model";
import { normalizeSourceUrl, validatedSourceUrl } from "../url";
import { AppError } from "../security/errors";
import { parseHtmlDeadline, parseStructuredDeadline, unknownDeadline } from "./deadline";

type Node = Record<string, unknown>;
function plain(value: unknown, max = 240): string {
  if (typeof value !== "string") return "";
  const $ = load(value); $("script,style").remove();
  return $.text().replace(/\s+/g, " ").trim().slice(0, max);
}
function findJobs($: CheerioAPI): Node[] {
  const jobs: Node[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const stack: unknown[] = [JSON.parse($(el).text())]; let visited = 0;
      while (stack.length && visited++ < 10000) {
        const next = stack.pop();
        if (!next || typeof next !== "object") continue;
        if (Array.isArray(next)) { stack.push(...next); continue; }
        const node = next as Node;
        const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
        if (types.some(t => typeof t === "string" && /(?:^|[/#])JobPosting$/.test(t))) jobs.push(node);
        stack.push(...Object.values(node).filter(v => v && typeof v === "object"));
      }
    } catch { /* A broken block must not prevent HTML fallback or other valid blocks. */ }
  });
  return jobs;
}
function references(node: Node): string[] {
  return [node.url, node["@id"], node.mainEntityOfPage].flatMap(v => {
    if (typeof v === "string") return [v];
    if (v && typeof v === "object") { const obj = v as Node; return [obj["@id"], obj.url].filter((s): s is string => typeof s === "string"); }
    return [];
  });
}

export function publicPostingText(html: Buffer, charset?: string): string | null {
  const $ = loadBuffer(html, { encoding: { defaultEncoding: "utf-8", ...(charset ? { transportLayerEncodingLabel: charset } : {}) } });
  const jobs = findJobs($);
  if (jobs.length > 1) return null;
  const description = jobs[0]?.description;
  const clean = (markup: CheerioAPI, selector: string) => {
    markup("script,style,noscript,template,iframe,nav,footer,aside,header,form,[hidden],[aria-hidden='true']").remove();
    const root = markup(selector).first();
    root.find("br").replaceWith("\n");
    root.find("p,div,li,dt,dd,tr,h1,h2,h3,h4,section,article").prepend("\n").append("\n");
    return root.text().split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  };
  const text = typeof description === "string" ? clean(load(description), "body")
    : clean($, "main,article,[role='main']");
  // An application shell, status page or OCR hint does not constitute a JD.
  if (text.length < 60 || (!description && !/자격|필수|우대|담당업무|required|qualifications/i.test(text))) return null;
  const title = plain(jobs[0]?.title);
  const body = title && !text.split("\n").includes(title) ? `${title}\n${text}` : text;
  return body.length <= 40_000 ? body : null;
}

export function publisherIdentity(html: Buffer, sourceUrl: string, charset?: string) {
  const $ = loadBuffer(html, { encoding: { defaultEncoding: "utf-8", ...(charset ? { transportLayerEncodingLabel: charset } : {}) } });
  const source = new URL(sourceUrl);
  const sourceHost = source.hostname.replace(/^www\./i, "").toLowerCase();
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    try {
      const stack: unknown[] = [JSON.parse($(script).text())]; let visited = 0;
      while (stack.length && visited++ < 10_000) {
        const next = stack.pop();
        if (!next || typeof next !== "object") continue;
        if (Array.isArray(next)) { stack.push(...next); continue; }
        const node = next as Node;
        const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
        const organization = types.some(type => typeof type === "string" && /(?:^|[/#])(?:Organization|Corporation|LocalBusiness)$/.test(type));
        const name = plain(node.name, 160);
        if (organization && name) {
          let identityUrl = source.href;
          if (typeof node.url === "string") {
            try {
              const parsed = new URL(node.url, source);
              if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password
                || parsed.hostname.replace(/^www\./i, "").toLowerCase() !== sourceHost) continue;
              identityUrl = parsed.href;
            } catch { continue; }
          }
          return { name, url: identityUrl, source: "json-ld-organization" as const };
        }
        stack.push(...Object.entries(node)
          .filter(([key, value]) => key !== "hiringOrganization" && value && typeof value === "object")
          .map(([, value]) => value));
      }
    } catch { /* Broken structured data is not publisher evidence. */ }
  }
  const siteName = plain($('meta[property="og:site_name"],meta[name="application-name"]').first().attr("content"), 160);
  if (siteName) return { name: siteName, url: source.href, source: "site-metadata" as const };
  return null;
}

export function relatedJobLinks(html: Buffer, sourceUrl: string, charset?: string) {
  const $ = loadBuffer(html, { encoding: { defaultEncoding: "utf-8", ...(charset ? { transportLayerEncodingLabel: charset } : {}) } });
  const found = new Map<string, { url: string; title: string; snippet: string; linked_from_url: string }>();
  const current = new URL(sourceUrl);
  current.hash = "";
  $("a[href]").each((_, node) => {
    if (found.size >= 8) return false;
    const title = $(node).text().replace(/\s+/g, " ").trim().slice(0, 160);
    const href = $(node).attr("href") ?? "";
    if (!title || !/채용|직무|공고|상세|지원자격|첨부|position|engineer|job|career|recruit|join|opportunit|opening|vacanc|talent/i.test(`${title} ${href}`)) return;
    try {
      const url = new URL(href, current);
      url.hash = "";
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href === current.href || url.href.length > 2048) return;
      const previous = found.get(url.href);
      const labels = [...new Set([...(previous?.title.split(" | ") ?? []), title])].join(" | ").slice(0, 160);
      found.set(url.href, { url: url.href, title: labels, snippet: "원문에 연결된 공개 자료 후보", linked_from_url: current.href });
    } catch { /* Invalid links cannot become candidates. */ }
  });
  return [...found.values()];
}
export function extractJob(html: string | Buffer, sourceUrl: string, charset?: string): AnalysisResult {
  const $ = typeof html === "string" ? load(html) : loadBuffer(html, { encoding: { defaultEncoding: "utf-8", ...(charset ? { transportLayerEncodingLabel: charset } : {}) } });
  const jobs = findJobs($);
  const result: AnalysisResult = { draft: emptyDraft(validatedSourceUrl(sourceUrl)), method: "manual",
    sources: { company: null, position: null, deadline: null }, warnings: [] };
  let job: Node | undefined;
  if (jobs.length === 1) job = jobs[0];
  else if (jobs.length > 1) {
    const matched = jobs.filter(j => references(j).some(ref => {
      try { return normalizeSourceUrl(new URL(ref, sourceUrl).href) === normalizeSourceUrl(sourceUrl); } catch { return false; }
    }));
    if (matched.length === 1) job = matched[0];
    else { result.warnings.push("여러 채용 공고가 포함된 페이지입니다. 개별 공고 URL을 입력하거나 직접 작성해 주세요."); return result; }
  }
  const meta = (name: string) => plain($(`meta[property="${name}"],meta[name="${name}"]`).first().attr("content"));
  const title = meta("og:title") || plain($("title").first().text());
  $("script,style,noscript,template,iframe,svg,nav,footer,aside,header,[hidden],[aria-hidden='true'],[style*='display:none'],[style*='display: none']").remove();
  const main = $("main,[role='main']").first();
  const root = main.length ? main : $("body");
  root.find("br").replaceWith("\n");
  root.find("p,div,li,dt,dd,tr,h1,h2,h3,h4,section,article").prepend("\n").append("\n");
  const text = root.text().slice(0, 250000);
  if ((!job && /로그인|sign\s*in|log\s*in/i.test(title) && ($('input[type="password"]').length || text.trim().length < 1500))
      || /verify you are human|checking your browser|captcha challenge|access denied|접근이 차단/i.test(`${title} ${text.slice(0, 1500)}`)) {
    throw new AppError("ACCESS_RESTRICTED", "로그인 또는 접근 제한 화면이 반환되었습니다. 제한을 우회하지 않으며 직접 입력할 수 있습니다.");
  }
  // Corroborate explicit job-title labels with metadata instead of splitting arbitrary headings.
  const labeledPosition = plain(text.match(/(?:^|\n)\s*(?:직무명|채용직무|Job\s*Title)\s*[:：]?\s*\n\s*([^\n]{2,240})/i)?.[1]);
  const titlePrefix = labeledPosition ? `Job: ${labeledPosition} at ` : "";
  const labeledTitleCompany = titlePrefix && title.startsWith(titlePrefix) ? plain(title.slice(titlePrefix.length), 160) : "";
  const htmlDeadline = parseHtmlDeadline(text);
  let deadline = unknownDeadline();
  if (job) {
    result.method = "json-ld";
    const organization = job.hiringOrganization;
    result.draft.company = plain(typeof organization === "string" ? organization : (organization as Node | undefined)?.name, 160);
    result.draft.position = plain(job.title);
    if (result.draft.company) result.sources.company = "json-ld";
    if (result.draft.position) result.sources.position = "json-ld";
    deadline = parseStructuredDeadline(job.validThrough);
    if (deadline.status !== "unknown") result.sources.deadline = "json-ld";
    if (deadline.warning) result.warnings.push(deadline.warning);
    if (deadline.status !== "unknown" && htmlDeadline.status !== "unknown"
      && (deadline.status !== htmlDeadline.status || deadline.date !== htmlDeadline.date || (deadline.time && htmlDeadline.time && deadline.time !== htmlDeadline.time))) {
      deadline = unknownDeadline(); result.sources.deadline = null;
      result.warnings.push("구조화 데이터와 본문의 마감 정보가 다릅니다. 직접 확인해 주세요.");
    } else if (deadline.status === "unknown" && !deadline.warning) {
      deadline = htmlDeadline;
      if (deadline.status !== "unknown") result.sources.deadline = "html";
    }
  } else deadline = htmlDeadline;
  if (!result.draft.company) {
    const organization = plain($('[itemprop="hiringOrganization"] [itemprop="name"]').first().text(), 160)
      || plain($('[itemprop="hiringOrganization"]').first().attr("content"), 160);
    const labeled = text.match(/(?:^|\n)\s*(?:기업명|회사명|채용기업)\s*(?:[:：]\s*([^\n]{2,160})|\n+\s*([^\n]{2,160}))/);
    result.draft.company = organization || plain(labeled?.[1] ?? labeled?.[2], 160);
    if (!result.draft.company && labeledTitleCompany) {
      result.draft.company = labeledTitleCompany; result.sources.company = "metadata";
      result.warnings.push("기업명은 직무 라벨과 일치하는 페이지 메타데이터에서 찾았습니다. 원본과 비교해 주세요.");
    }
    if (result.draft.company && !result.sources.company) result.sources.company = "html";
    // Only a clear title separator supplies a company candidate; never use platform site_name.
    if (!result.draft.company) {
      const parts = title.split(/\s+[|｜]\s+/);
      if (parts.length === 2 && parts[1].length <= 80 && !/채용|careers?|jobs?|잡코리아|사람인|원티드|리멤버|ninehire/i.test(parts[1])) {
        result.draft.company = parts[1].trim(); result.sources.company = "metadata";
        result.warnings.push("기업명은 페이지 제목의 후보입니다. 실제 채용 기업인지 확인해 주세요.");
      }
    }
  }
  if (!result.draft.position) {
    const h1 = labeledPosition || plain(root.find("h1").first().text());
    result.draft.position = h1 || (title.includes(" | ") ? title.split(" | ")[0] : title);
    if (result.draft.position) { result.sources.position = h1 ? "html" : "metadata"; result.warnings.push("직무명을 페이지 제목에서 찾았습니다. 원본과 비교해 주세요."); }
  }
  result.draft.deadlineDate = deadline.date;
  result.draft.deadlineTime = deadline.time;
  result.draft.deadlineStatus = deadline.status;
  if (!job && deadline.status !== "unknown") result.sources.deadline = "html";
  if (deadline.warning) result.warnings.push(deadline.warning);
  if (!job && Object.values(result.sources).some(Boolean)) result.method = "html";
  if (!result.draft.company) result.warnings.push("기업명을 찾지 못했습니다. 직접 입력해 주세요.");
  if (!result.draft.position) result.warnings.push("직무를 찾지 못했습니다. 직접 입력해 주세요.");
  if (deadline.status === "unknown") result.warnings.push("명확한 마감 정보를 찾지 못했습니다. 추정하지 않고 미확정으로 남겼습니다.");
  if (deadline.status === "scheduled" && !deadline.time) result.warnings.push("마감 시간은 자동으로 채우지 않았습니다. 미기재 시 빈칸으로 저장하세요.");
  result.warnings = [...new Set(result.warnings)];
  return result;
}
