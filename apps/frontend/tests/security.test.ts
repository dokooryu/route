import { beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));
import { fetchJobPage, fetchPublicJson, fetchPublicImage, MAX_IMAGE_BYTES, isPublicIp, MAX_HTML_BYTES, pinnedLookup, validateAddresses, validatePublicUrl } from "@/lib/security/safe-fetch";
function response(status: number, body: Buffer | string, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)]), { statusCode: status, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
}
function withResponses(...responses: ReturnType<typeof response>[]) {
  mocks.request.mockImplementation((_url, _options, callback) => {
    const request = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: () => { queueMicrotask(() => callback(responses.shift())); } });
    return request;
  });
}
beforeEach(() => { vi.clearAllMocks(); mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]); });
describe("public network validation", () => {
  it.each(["127.0.0.1", "0.0.0.0", "10.0.0.1", "172.16.0.1", "192.168.0.1", "100.64.0.1", "169.254.169.254", "192.0.0.5", "192.0.2.1", "198.18.0.1", "198.51.100.1", "203.0.113.1", "224.0.0.1", "240.0.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1", "2002:7f00:1::1", "3fff::1"])("rejects private/special IP %s", address => expect(isPublicIp(address)).toBe(false));
  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("allows public IP %s", address => expect(isPublicIp(address)).toBe(true));
  it.each(["http://2130706433", "http://0x7f000001", "http://[::1]", "http://localhost", "https://service.internal", "https://example.com:8080", "ftp://example.com", "https://user:pass@example.com"])("rejects unsafe URL %s", value => expect(() => validatePublicUrl(value)).toThrow());
  it("rejects mixed public/private DNS results", () => expect(() => validateAddresses([{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }])).toThrow("내부"));
  it("pins the verified DNS address for the real connection", () => {
    const callback = vi.fn(); const lookup = pinnedLookup({ address: "8.8.8.8", family: 4 });
    lookup("changed.example.com", {}, callback); expect(callback).toHaveBeenCalledWith(null, "8.8.8.8", 4);
  });
  it("supports Node lookup all mode without DNS re-resolution", () => {
    const callback = vi.fn(); const lookup = pinnedLookup({ address: "8.8.8.8", family: 4 });
    lookup("changed.example.com", { all: true }, callback); expect(callback).toHaveBeenCalledWith(null, [{ address: "8.8.8.8", family: 4 }]);
  });
  it("preserves trailing slash and signed query", () => expect(validatePublicUrl("https://example.com/jobs/?sig=a%20b").href).toBe("https://example.com/jobs/?sig=a%20b"));
});
describe("safe HTML fetching", () => {
  it("gets actual response bytes through a pinned connection", async () => {
    withResponses(response(200, "<h1>job</h1>")); const result = await fetchJobPage("https://example.com/jobs");
    expect(result.body.toString()).toBe("<h1>job</h1>");
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][1]).toMatchObject({ agent: false, family: 4, lookup: expect.any(Function) });
  });
  it("revalidates redirect DNS and stops before an internal HTTP request", async () => {
    mocks.lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]).mockResolvedValueOnce([{ address: "10.0.0.1", family: 4 }]);
    withResponses(response(302, "", { location: "https://private.example.com/job" }));
    await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("내부"); expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("rejects an internal literal redirect without connecting", async () => {
    withResponses(response(302, "", { location: "http://169.254.169.254/latest" }));
    await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("내부"); expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("bounds redirect loops", async () => {
    withResponses(...Array.from({ length: 4 }, () => response(302, "", { location: "/again" })));
    await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("이동이 너무"); expect(mocks.request).toHaveBeenCalledTimes(4);
  });
  it("successfully follows a slash redirect without removing it", async () => {
    withResponses(response(301, "", { location: "/jobs/" }), response(200, "ok"));
    expect((await fetchJobPage("https://example.com/jobs")).url).toBe("https://example.com/jobs/");
  });
  it.each([401, 403, 429])("reports access restrictions (HTTP %s)", async status => {
    withResponses(response(status, "denied")); await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("우회하지");
  });
  it("rejects non-HTML responses", async () => {
    withResponses(response(200, "%PDF", { "content-type": "application/pdf" })); await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("HTML");
  });
  it("bounds bodies even when Content-Length is absent", async () => {
    withResponses(response(200, Buffer.alloc(MAX_HTML_BYTES + 1))); await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("너무 큽니다");
  });
  it("bounds decompressed HTML to prevent compression bombs", async () => {
    withResponses(response(200, gzipSync(Buffer.alloc(MAX_HTML_BYTES + 1)), { "content-encoding": "gzip" })); await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("너무 큽니다");
  });
  it("does not connect when DNS resolution fails", async () => {
    mocks.lookup.mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
    await expect(fetchJobPage("https://example.com/jobs")).rejects.toThrow("주소를 찾을"); expect(mocks.request).not.toHaveBeenCalled();
  });
});

describe("outbound transport error classification", () => {
  it.each([
    ["EACCES", "NETWORK_PERMISSION_DENIED"],
    ["EPERM", "NETWORK_PERMISSION_DENIED"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "TLS_ERROR"],
    ["ETIMEDOUT", "TIMEOUT"],
    ["ENETUNREACH", "NETWORK_ERROR"],
  ])("classifies %s", async (code, expected) => {
    mocks.request.mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        end: () => queueMicrotask(() => request.emit("error", Object.assign(new Error("transport"), { code }))),
      });
      return request;
    });
    await expect(fetchJobPage("https://example.com/jobs")).rejects.toMatchObject({ code: expected });
  });
});

describe("public JSON uses the same SSRF-safe transport", () => {
  it("reads JSON through a pinned connection", async () => {
    withResponses(response(200, '{"recruitNoticeSn":269180}', { "content-type": "application/json; charset=utf-8" }));
    expect(await fetchPublicJson("https://recruit.kakaobank.com/api/recruits/269180")).toMatchObject({ data: { recruitNoticeSn: 269180 } });
    expect(mocks.request.mock.calls[0][1]).toMatchObject({ agent: false, lookup: expect.any(Function), headers: { Accept: "application/json" } });
  });
  it("rejects HTML access screens in place of JSON", async () => {
    withResponses(response(200, "<html>login</html>"));
    await expect(fetchPublicJson("https://example.com/api")).rejects.toMatchObject({ code: "NOT_JSON" });
  });
  it("reports malformed JSON", async () => {
    withResponses(response(200, '{broken', { "content-type": "application/json" }));
    await expect(fetchPublicJson("https://example.com/api")).rejects.toMatchObject({ code: "INVALID_JSON" });
  });
  it("revalidates JSON redirects before accessing internal destinations", async () => {
    withResponses(response(302, "", { location: "http://169.254.169.254/latest" }));
    await expect(fetchPublicJson("https://example.com/api")).rejects.toMatchObject({ code: "UNSAFE_URL" });
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
});
describe("posting images use the same SSRF-safe transport", () => {
  const png = Buffer.from([137,80,78,71,13,10,26,10]);
  it("downloads raster bytes through a pinned connection", async () => {
    withResponses(response(200, png, { "content-type": "image/png" }));
    expect((await fetchPublicImage("https://example.com/poster.png")).body).toEqual(png);
    expect(mocks.request.mock.calls[0][1]).toMatchObject({ agent: false, lookup: expect.any(Function) });
  });
  it("rejects SVG rather than rendering external resources", async () => {
    withResponses(response(200, '<svg xmlns="http://www.w3.org/2000/svg"/>', { "content-type": "image/svg+xml" }));
    await expect(fetchPublicImage("https://example.com/poster.svg")).rejects.toMatchObject({ code: "NOT_IMAGE" });
  });
  it("checks actual image signatures instead of trusting Content-Type", async () => {
    withResponses(response(200, '<svg/>', { "content-type": "image/png" }));
    await expect(fetchPublicImage("https://example.com/poster.png")).rejects.toMatchObject({ code: "NOT_IMAGE" });
  });
  it("blocks private image redirects before connecting", async () => {
    withResponses(response(302, "", { location: "http://169.254.169.254/latest" }));
    await expect(fetchPublicImage("https://example.com/poster.png")).rejects.toMatchObject({ code: "UNSAFE_URL" });
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("bounds image bytes independently of HTML limits", async () => {
    withResponses(response(200, Buffer.alloc(MAX_IMAGE_BYTES + 1), { "content-type": "image/png" }));
    await expect(fetchPublicImage("https://example.com/poster.png")).rejects.toMatchObject({ code: "PAGE_TOO_LARGE" });
  });
});
describe("Kia public service identification", () => {
  it("uses fixed anonymous markers on the official Kia origin without account credentials", async () => {
    withResponses(response(200, '{"status":200}', { "content-type": "application/json" }));
    await fetchPublicJson("https://career.kia.com/api/rec/AP-KM-FO-02900", undefined, { profile: "kia" });
    const headers = mocks.request.mock.calls[0][1].headers;
    expect(headers["X-HKMC-SERVICE"]).toBe("KM");
        expect(headers["X-HKMC-TOKEN"]).toBe("null");
    expect(headers["X-HKMC-EMP-TOKEN"]).toBe("null");
    expect(Object.keys(headers).some(key => /cookie|authorization/i.test(key))).toBe(false);
  });
  it("does not send Kia-specific headers to other origins", async () => {
    withResponses(response(200, '{"status":200}', { "content-type": "application/json" }));
    await fetchPublicJson("https://example.com/api", undefined, { profile: "kia" });
        expect(mocks.request.mock.calls[0][1].headers["X-HKMC-SERVICE"]).toBeUndefined();
    expect(mocks.request.mock.calls[0][1].headers["X-HKMC-TOKEN"]).toBeUndefined();
    expect(mocks.request.mock.calls[0][1].headers["X-HKMC-EMP-TOKEN"]).toBeUndefined();
  });
  it("does not forward the service label after a cross-origin redirect", async () => {
    withResponses(response(302, "", { location: "https://example.com/api" }), response(200, '{"status":200}', { "content-type": "application/json" }));
    await fetchPublicJson("https://career.kia.com/api/rec/AP-KM-FO-02900", undefined, { profile: "kia" });
    expect(mocks.request.mock.calls[0][1].headers["X-HKMC-SERVICE"]).toBe("KM");
        expect(mocks.request.mock.calls[1][1].headers["X-HKMC-SERVICE"]).toBeUndefined();
    expect(mocks.request.mock.calls[1][1].headers["X-HKMC-TOKEN"]).toBeUndefined();
    expect(mocks.request.mock.calls[1][1].headers["X-HKMC-EMP-TOKEN"]).toBeUndefined();
  });
});
