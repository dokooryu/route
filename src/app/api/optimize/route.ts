import { NextResponse } from "next/server";
import { OptimizationInputError, validateOptimizationInput } from "@/lib/optimization/input";
import { PythonOptimizerError, runPythonOptimizer } from "@/lib/optimization/python-runner";
export const runtime = "nodejs";
export const maxDuration = 30;
const MAX_BODY_BYTES = 512 * 1024;
async function readInput(request: Request): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) throw new PythonOptimizerError("INVALID_BODY", "JSON 요청이 필요합니다.", 415);
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) throw new PythonOptimizerError("INVALID_BODY", "계산 요청이 너무 큽니다.", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new PythonOptimizerError("INVALID_BODY", "비교할 공고와 가용 시간이 필요합니다.", 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BODY_BYTES) { await reader.cancel(); throw new PythonOptimizerError("INVALID_BODY", "계산 요청이 너무 큽니다.", 413); }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof PythonOptimizerError) throw error;
    if (request.signal.aborted) throw new PythonOptimizerError("REQUEST_ABORTED", "비교 요청이 취소되었습니다.", 499);
    throw new PythonOptimizerError("INVALID_BODY", "계산 요청의 JSON 형식을 확인해 주세요.", 400);
  } finally { reader.releaseLock(); }
}
export async function POST(request: Request) {
  try {
    const requestUrl = new URL(request.url);
    const requestHost = request.headers.get("host") ?? requestUrl.host;
    const origin = request.headers.get("origin");
    if (origin && origin !== `${requestUrl.protocol}//${requestHost}`) throw new PythonOptimizerError("ORIGIN", "다른 사이트의 계산 요청은 허용되지 않습니다.", 403);
    if (request.signal.aborted) throw new PythonOptimizerError("REQUEST_ABORTED", "비교 요청이 취소되었습니다.", 499);
    const input = validateOptimizationInput(await readInput(request));
    const result = await runPythonOptimizer(input, request.signal);
    return NextResponse.json({ result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const safe = error instanceof PythonOptimizerError ? error
      : error instanceof OptimizationInputError ? new PythonOptimizerError("INVALID_INPUT", error.message, 400)
      : new PythonOptimizerError("OPTIMIZATION_FAILED", "비교 계산에 실패했습니다. 다시 시도해 주세요.", 500);
    return NextResponse.json({ error: { code: safe.code, message: safe.message } }, { status: safe.status, headers: { "Cache-Control": "no-store" } });
  }
}