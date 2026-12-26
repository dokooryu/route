import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { captureJobUrl } from "@/lib/extraction/analyze";
import { AppError } from "@/lib/security/errors";
import { validatedSourceUrl } from "@/lib/url";

export async function POST(request: NextRequest) {
  const secret = Buffer.from(process.env.ROUTE_AGENT_DEMO_TOKEN ?? "");
  const sent = Buffer.from(request.headers.get("x-route-demo-token") ?? "");
  if (secret.length < 32 || sent.length !== secret.length || !timingSafeEqual(sent, secret)) {
    return NextResponse.json({ detail: "Not found" }, { status: 404 });
  }

  try {
    const input: unknown = await request.json();
    if (!input || typeof input !== "object" || !("url" in input) || typeof input.url !== "string") {
      return NextResponse.json({ status: "unsupported" });
    }
    const url = validatedSourceUrl(input.url);
    if (/\.pdf$/i.test(new URL(url).pathname)) return NextResponse.json({ status: "unsupported" });
    const { analysis, text, links, publisher, redirects, requestedUrl, pageUrl, capturedAt } = await captureJobUrl(url, request.signal, true);
    const { draft, sources, warnings } = analysis;
    const listing = warnings.some(warning => warning.includes("여러 채용 공고"));
    return NextResponse.json({
      status: listing ? "listing" : text ? "ok" : "no_text",
      requested_url: requestedUrl,
      redirects,
      retrieved_at: capturedAt,
      links,
      publisher_identity: publisher,
      posting: {
        source_url: pageUrl, company: draft.company || null, title: draft.position || null,
        captured_at: capturedAt, warnings: warnings.slice(0, 12).map(warning => warning.slice(0, 240)),
        collected_metadata: { company_source: sources.company, position_source: sources.position, deadline_source: sources.deadline,
          deadline_date: draft.deadlineDate, deadline_time: draft.deadlineTime, deadline_status: draft.deadlineStatus },
        documents: text ? [{ text, kind: "official_jd", origin: "public_page", url: pageUrl, retrieved_at: capturedAt }] : [],
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (cause) {
    const status = cause instanceof AppError && ["INVALID_SOURCE_DATA", "NOT_HTML", "ENCODING", "PAGE_TOO_LARGE"].includes(cause.code)
      ? "unsupported" : "source_failure";
    return NextResponse.json({ status, error_code: cause instanceof AppError ? cause.code : "CAPTURE_ERROR" });
  }
}
