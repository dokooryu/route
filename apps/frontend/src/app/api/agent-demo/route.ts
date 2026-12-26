import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { requestOrigin } from "@/lib/security/request-origin";
import { captureJobUrl } from "@/lib/extraction/analyze";
import { AppError } from "@/lib/security/errors";
import { validatedSourceUrl } from "@/lib/url";

const cookieName = "route-agent-demo";
const idPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const localJob = /^local_[a-f\d]{32}$/;
let activeCaptures = 0;
const sign = (id: string, key: string) => createHmac("sha256", key).update(id).digest("hex");

function sessionFrom(cookie: string | undefined, key: string): string {
  const [id, sig] = (cookie ?? "").split(".");
  if (!idPattern.test(id) || !/^[\da-f]{64}$/.test(sig ?? "")) return randomUUID();
  return timingSafeEqual(Buffer.from(sig), Buffer.from(sign(id, key))) ? id : randomUUID();
}

async function proxy(request: NextRequest, path: string, payload?: unknown) {
  const token = process.env.ROUTE_AGENT_DEMO_TOKEN ?? "";
  const port = Number(process.env.ROUTE_AGENT_DEMO_PORT ?? "8000");
  if (token.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return NextResponse.json({ detail: "시연 서버가 구성되지 않았습니다." }, { status: 404 });
  }

  const session = sessionFrom(request.cookies.get(cookieName)?.value, token);
  let result: NextResponse;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/demo/${path}`, {
      method: request.method,
      headers: {
        "X-Route-Demo-Token": token,
        "X-Route-Demo-Session": session,
        "Content-Type": "application/json",
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(185_000),
    });
    result = NextResponse.json(await response.json(), { status: response.status });
  } catch {
    result = NextResponse.json({ detail: "로컬 Agent 서버에 연결하지 못했습니다." }, { status: 502 });
  }
  result.headers.set("Cache-Control", "no-store");
  result.cookies.set(cookieName, `${session}.${sign(session, token)}`, {
    httpOnly: true, sameSite: "strict", secure: request.nextUrl.protocol === "https:",
    path: "/api/agent-demo", maxAge: 30 * 86400,
  });
  return result;
}

export async function GET(request: NextRequest) {
  if (request.nextUrl.searchParams.get("view") === "search") return proxy(request, "search");
  const jobId = request.nextUrl.searchParams.get("jobId");
  const revision = request.nextUrl.searchParams.get("revision");
  if (jobId && localJob.test(jobId) && (!revision || /^v_[a-f\d]{24}$/.test(revision))) {
    return proxy(request, `postings/${jobId}${revision ? `?revision=${revision}` : ""}`);
  }
  return proxy(request, request.nextUrl.searchParams.get("view") === "profile" ? "profile" : "state");
}

export async function POST(request: NextRequest) {
  if (request.headers.get("origin") !== requestOrigin(request)) {
    return NextResponse.json({ detail: "허용되지 않은 요청 출처입니다." }, { status: 403 });
  }
  const reader = request.body?.getReader();
  if (!reader) return NextResponse.json({ detail: "요청이 비어 있습니다." }, { status: 400 });
  const chunks: Uint8Array[] = [];
  let length = 0;
  let input: unknown;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1_500_000) {
        await reader.cancel();
        return NextResponse.json({ detail: "요청이 너무 큽니다." }, { status: 413 });
      }
      chunks.push(value);
    }
    input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return NextResponse.json({ detail: "요청 형식을 확인해 주세요." }, { status: 400 });
  } finally {
    reader.releaseLock();
  }

  if (!input || typeof input !== "object") {
    return NextResponse.json({ detail: "요청 형식을 확인해 주세요." }, { status: 400 });
  }
  const { action, runId, jobId, data, autoAssess } = input as {
    action?: string; runId?: string; jobId?: string; data?: unknown; autoAssess?: unknown;
  };
  const auto_assess = autoAssess === true;
  if (action === "start" || action === "step") return proxy(request, action);
  if (action === "search" && data && typeof data === "object") return proxy(request, "search", data);
  if (action === "verifyCollection" && typeof runId === "string" && idPattern.test(runId)) {
    return proxy(request, `search/${runId}/verify`);
  }
  if ((action === "approve" || action === "reject") && typeof runId === "string" && idPattern.test(runId)) {
    return proxy(request, `approvals/${runId}`, { decision: action });
  }
  if (action === "assess" && typeof jobId === "string" && localJob.test(jobId)) {
    return proxy(request, `postings/${jobId}/assess`);
  }
  if (action === "profile" && data && typeof data === "object") return proxy(request, "profile", data);
  if ((action === "import" || action === "text") && Array.isArray(data)) {
    const postings = data.map(posting => {
      if (!posting || typeof posting !== "object" || !Array.isArray(posting.documents)) return posting;
      return {
        ...posting,
        documents: posting.documents.map((item: unknown) => item && typeof item === "object"
          ? { ...item, origin: action === "import" ? "json_jd"
            : "origin" in item && item.origin === "user_text" ? "user_text" : "user_official_jd" }
          : item),
      };
    });
    return proxy(request, "postings", { postings, auto_assess });
  }
  if (action === "capture" && typeof data === "string") {
    if ((process.env.ROUTE_AGENT_DEMO_TOKEN ?? "").length < 32) {
      return NextResponse.json({ detail: "시연 서버가 구성되지 않았습니다." }, { status: 404 });
    }
    let url: string;
    try { url = validatedSourceUrl(data); }
    catch { return NextResponse.json({ detail: "올바른 공개 공고 URL을 입력해 주세요." }, { status: 422 }); }
    if (activeCaptures >= 3) return NextResponse.json({ detail: "공고 조회가 진행 중입니다." }, { status: 429 });
    activeCaptures++;
    try {
      const { analysis, text, capturedAt } = await captureJobUrl(url, request.signal);
      const { draft, sources, method, warnings } = analysis;
      return await proxy(request, "postings", { auto_assess, postings: [{
        source_url: draft.sourceUrl, company: draft.company || null, title: draft.position || null,
        captured_at: capturedAt,
        collected_metadata: {
          verification_origin: method, company_source: sources.company, position_source: sources.position,
          deadline_source: sources.deadline, deadline_date: draft.deadlineDate,
          deadline_time: draft.deadlineTime, deadline_status: draft.deadlineStatus,
        },
        documents: text ? [{ text, kind: "official_jd", origin: "public_page", url: draft.sourceUrl, retrieved_at: capturedAt }] : [],
        warnings: text ? warnings : [...warnings, "확인할 수 있는 JD 본문이 없습니다. 원문 직접 입력이 필요합니다."],
      }] });
    } catch (cause) {
      return await proxy(request, "postings", { auto_assess, postings: [{
        source_url: url,
        warnings: [cause instanceof AppError ? cause.message : cause instanceof Error ? cause.message : "원문 조회에 실패했습니다. 공개 원문을 직접 입력할 수 있습니다."],
      }] });
    } finally { activeCaptures--; }
  }
  return NextResponse.json({ detail: "요청한 작업을 수행할 수 없습니다." }, { status: 400 });
}
