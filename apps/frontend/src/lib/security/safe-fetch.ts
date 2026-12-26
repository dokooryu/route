import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";
import { validatedSourceUrl } from "../url";
import { AppError } from "./errors";

export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const BLOCKED_HOST = /(^|\.)(localhost|local|internal|lan|home|test|invalid|onion)$/i;
export function isPublicIp(address: string): boolean {
  try {
    const parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6") {
      const v6 = parsed as ipaddr.IPv6;
      if (v6.isIPv4MappedAddress()) return false;
      // Only global unicast IPv6; reject transition, local, multicast and special ranges.
      return v6.range() === "unicast" && v6.match(ipaddr.parse("2000::") as ipaddr.IPv6, 3)
        && !v6.match(ipaddr.parse("2001::") as ipaddr.IPv6, 23)
        && !v6.match(ipaddr.parse("3fff::") as ipaddr.IPv6, 20);
    }
    if (parsed.range() !== "unicast") return false;
    const v4 = parsed as ipaddr.IPv4;
    return !v4.match(ipaddr.parse("192.0.0.0") as ipaddr.IPv4, 24)
      && !v4.match(ipaddr.parse("192.88.99.0") as ipaddr.IPv4, 24);
  } catch { return false; }
}
export function validatePublicUrl(value: string): URL {
  let url: URL;
  try { url = new URL(validatedSourceUrl(value)); }
  catch (error) { throw new AppError("INVALID_URL", error instanceof Error ? error.message : "URL을 확인해 주세요.", 400); }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.port || BLOCKED_HOST.test(host) || (!host.includes(".") && !host.includes(":"))) {
    throw new AppError("UNSAFE_URL", "공개된 웹사이트의 기본 포트 URL만 분석할 수 있습니다.", 400);
  }
  if (ipaddr.isValid(host) && !isPublicIp(host)) throw new AppError("UNSAFE_URL", "내부 네트워크 또는 특수 IP 주소에는 접근할 수 없습니다.", 400);
  return url;
}
export type ResolvedAddress = { address: string; family: number };
export function validateAddresses(addresses: ResolvedAddress[]): ResolvedAddress {
  if (!addresses.length || addresses.some(a => ![4, 6].includes(a.family) || !isPublicIp(a.address))) {
    throw new AppError("UNSAFE_DNS", "내부 또는 특수 네트워크로 연결되는 주소는 허용되지 않습니다.", 400);
  }
  return addresses.find(a => a.family === 4) ?? addresses[0];
}
function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new AppError("TIMEOUT", "페이지 응답 시간이 초과되었습니다. 잠시 후 다시 시도하거나 직접 입력해 주세요.", 504));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
export function pinnedLookup(selected: ResolvedAddress): LookupFunction {
  return ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [selected]);
    else callback(null, selected.address, selected.family);
  }) as LookupFunction;
}
type Hop = { status: number; location?: string; body: Buffer; contentType: string };
export type RedirectHop = { from_url: string; status: 301 | 302 | 303 | 307 | 308; to_url: string };
function getHop(url: URL, selected: ResolvedAddress, signal: AbortSignal, expectedType: "html" | "json" | "image", profile?: "kia"): Promise<Hop> {
  return new Promise((resolve, reject) => {
    const byteLimit = expectedType === 'image' ? MAX_IMAGE_BYTES : MAX_HTML_BYTES;
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, {
      method: "GET", agent: false, lookup: pinnedLookup(selected), family: selected.family,
      signal, maxHeaderSize: 32 * 1024,
      headers: { "User-Agent": "ROUTE/0.1 (job posting metadata reader)",
                // Kia requires explicit literal-null markers even for its public, signed-out client.
        // These constants are not account credentials; never forward caller tokens or cookies.
        ...(profile === "kia" && url.origin === "https://career.kia.com"
          ? { "X-HKMC-SERVICE": "KM", "X-HKMC-TOKEN": "null", "X-HKMC-EMP-TOKEN": "null" } : {}),
        Accept: expectedType === "image" ? "image/png,image/jpeg,image/webp,image/gif" : expectedType === "json" ? "application/json" : "text/html,application/xhtml+xml", "Accept-Encoding": "gzip, deflate, br" },
    }, res => {
      const status = res.statusCode ?? 502;
      const contentType = String(res.headers["content-type"] ?? "");
      if ([301, 302, 303, 307, 308].includes(status)) {
        resolve({ status, location: res.headers.location, body: Buffer.alloc(0), contentType }); res.destroy(); return;
      }
      if (status < 200 || status >= 300) {
        const restricted = [401, 403, 429].includes(status);
        reject(new AppError(restricted ? "ACCESS_RESTRICTED" : "HTTP_ERROR", restricted
          ? `사이트가 접근을 제한했습니다 (HTTP ${status}). 로그인·접근 제한을 우회하지 않습니다. 직접 입력해 주세요.`
          : `공고 페이지를 가져오지 못했습니다 (HTTP ${status}). 원본 URL을 확인해 주세요.`, 422)); res.destroy(); return;
      }
      const matchesType = expectedType === "image" ? /^image\/(?:png|jpeg|webp|gif)\b/i.test(contentType) : expectedType === "json"
        ? /^application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType)
        : /^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType);
      if (!matchesType) {
        reject(new AppError(expectedType === "image" ? "NOT_IMAGE" : expectedType === "json" ? "NOT_JSON" : "NOT_HTML", expectedType === "image" ? "지원하는 공고 이미지 형식이 아닙니다." : expectedType === "json"
          ? "사이트가 공고 상세 데이터를 반환하지 않았습니다. 원본을 확인하거나 직접 입력해 주세요."
          : "HTML 채용 페이지 URL이 필요합니다. PDF·이미지는 직접 입력해 주세요.")); res.destroy(); return;
      }
      if (Number(res.headers["content-length"]) > byteLimit) {
        reject(new AppError("PAGE_TOO_LARGE", "페이지가 너무 큽니다. 직접 입력해 주세요.")); res.destroy(); return;
      }
      const encoding = String(res.headers["content-encoding"] ?? "identity").toLowerCase();
      const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
      if (encoding !== "identity" && !decoder) { reject(new AppError("ENCODING", "지원하지 않는 페이지 압축 형식입니다.")); res.destroy(); return; }
      let wire = 0; let size = 0;
      const fail = (error: Error) => { reject(error); req.destroy(); res.destroy(); decoder?.destroy(); };
      res.on("data", (chunk: Buffer) => { wire += chunk.length; if (wire > byteLimit) fail(new AppError("PAGE_TOO_LARGE", "페이지가 너무 큽니다. 직접 입력해 주세요.")); });
      res.on("error", fail);
      const stream = decoder ? res.pipe(decoder) : res;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > byteLimit) { fail(new AppError("PAGE_TOO_LARGE", "페이지가 너무 큽니다. 직접 입력해 주세요.")); return; }
        chunks.push(chunk);
      });
      stream.on("error", fail);
      stream.on("end", () => resolve({ status, body: Buffer.concat(chunks), contentType }));
    });
    req.on("error", reject);
    req.end();
  });
}
async function fetchResource(value: string, expectedType: "html" | "json" | "image", sharedSignal?: AbortSignal, profile?: "kia"): Promise<{ body: Buffer; url: string; charset?: string; redirects: RedirectHop[] }> {
  const signal = sharedSignal ?? AbortSignal.timeout(12_000);
  let url = validatePublicUrl(value);
  const redirects: RedirectHop[] = [];
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = ipaddr.isValid(hostname)
        ? [{ address: hostname, family: ipaddr.parse(hostname).kind() === "ipv4" ? 4 : 6 }]
        : await abortable(lookup(hostname, { all: true, verbatim: true }), signal);
      const selected = validateAddresses(addresses);
      const response = await getHop(url, selected, signal, expectedType, profile);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.location) throw new AppError("REDIRECT", "이동할 페이지 주소가 누락되었습니다.");
        if (hop === 3) throw new AppError("REDIRECT_LIMIT", "페이지 이동이 너무 많습니다. 최종 공고 URL을 입력해 주세요.");
        const next = validatePublicUrl(new URL(response.location, url).href);
        redirects.push({ from_url: url.href, status: response.status as RedirectHop["status"], to_url: next.href });
        url = next;
        continue;
      }
      return { body: response.body, url: url.href,
        charset: response.contentType.match(/charset\s*=\s*["']?([^\s;"']+)/i)?.[1], redirects };
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted) throw new AppError("TIMEOUT", "페이지 수집 시간이 초과되었습니다. 다시 시도하거나 직접 입력해 주세요.", 504);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") throw new AppError("DNS_ERROR", "웹사이트 주소를 찾을 수 없습니다. URL을 확인해 주세요.");
    if (code === "EACCES" || code === "EPERM") throw new AppError("NETWORK_PERMISSION_DENIED", "실행 환경에서 외부 연결 권한이 거부되었습니다.", 502);
    if (code === "ETIMEDOUT") throw new AppError("TIMEOUT", "외부 페이지 연결 시간이 초과되었습니다.", 504);
    if (code?.startsWith("ERR_TLS") || code?.startsWith("ERR_SSL") || /CERT|SSL|TLS/i.test(code ?? "")) {
      throw new AppError("TLS_ERROR", "외부 페이지의 TLS 인증을 확인하지 못했습니다.", 502);
    }
    if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"].includes(code ?? "")) {
      throw new AppError("NETWORK_ERROR", "외부 페이지에 네트워크 연결을 설정하지 못했습니다.", 502);
    }
    throw new AppError("FETCH_FAILED", "사이트 연결 또는 보안 인증서 확인에 실패했습니다. 원본 링크를 확인하거나 직접 입력해 주세요.");
  }
  throw new AppError("FETCH_FAILED", "페이지를 가져오지 못했습니다.");
}

export function fetchJobPage(value: string, signal?: AbortSignal) {
  return fetchResource(value, "html", signal);
}
export async function fetchPublicJson(value: string, signal?: AbortSignal, options?: { profile?: "kia" }): Promise<{ data: unknown; url: string }> {
  const response = await fetchResource(value, "json", signal, options?.profile);
  try { return { data: JSON.parse(response.body.toString("utf8")), url: response.url }; }
  catch { throw new AppError("INVALID_JSON", "공고 상세 데이터를 해석하지 못했습니다. 원본을 확인하거나 직접 입력해 주세요."); }
}
export async function fetchPublicImage(value: string, signal?: AbortSignal) {
  const response = await fetchResource(value, "image", signal);
  if (!isRasterImage(response.body)) throw new AppError("NOT_IMAGE", "이미지 파일의 실제 형식을 확인하지 못했습니다.");
  return response;
}
export function isRasterImage(buffer: Buffer): boolean {
  return (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
    || (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255)
    || (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString("ascii")))
    || (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP");
}
