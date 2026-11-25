import { NextResponse } from "next/server";
import { analyzeJobUrl } from "@/lib/extraction/analyze";
import { AppError } from "@/lib/security/errors";

export const runtime = "nodejs";
export const maxDuration = 90;
let activeRequests = 0;
async function readInput(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.includes("application/json")) throw new AppError("INVALID_BODY", "JSON 요청이 필요합니다.", 415);
  if (Number(request.headers.get("content-length")) > 8192) throw new AppError("INVALID_BODY", "요청이 너무 큽니다.", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new AppError("INVALID_BODY", "공고 URL이 필요합니다.", 400);
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 8192) { await reader.cancel(); throw new AppError("INVALID_BODY", "요청이 너무 큽니다.", 413); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("INVALID_BODY", "요청 형식을 확인해 주세요.", 400);
  } finally { reader.releaseLock(); }
}
export async function POST(request: Request) {
  let acquired = false;
  try {
    const origin = request.headers.get("origin");
    // Next's internal request URL can use localhost even when the browser uses 127.0.0.1.
    // Compare the origin with the incoming Host header, never an untrusted forwarded host.
    const requestUrl = new URL(request.url);
    const requestHost = request.headers.get("host") ?? requestUrl.host;
    const expectedOrigin = `${requestUrl.protocol}//${requestHost}`;
    if (origin && origin !== expectedOrigin) throw new AppError("ORIGIN", "다른 사이트의 분석 요청은 허용되지 않습니다.", 403);
    const input = await readInput(request);
    if (!input || typeof input !== "object" || !("url" in input) || typeof input.url !== "string" || !input.url.trim() || input.url.length > 2048) throw new AppError("INVALID_URL", "2,048자 이내의 공고 URL을 입력해 주세요.", 400);
    if (activeRequests >= 4) throw new AppError("BUSY", "분석 요청이 많습니다. 잠시 후 다시 시도해 주세요.", 429);
    activeRequests++; acquired = true;
    const result = await analyzeJobUrl(input.url, request.signal);
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const safe = error instanceof AppError ? error : new AppError("ANALYSIS_FAILED", "페이지를 분석하지 못했습니다. 원본을 확인하거나 직접 입력해 주세요.", 500);
    return NextResponse.json({ error: { code: safe.code, message: safe.message } }, { status: safe.status, headers: { "Cache-Control": "no-store" } });
  } finally { if (acquired) activeRequests--; }
}
