// Preserve request/source paths and query strings. Normalization is for duplicate keys only.
export function validatedSourceUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("올바른 공고 URL을 입력해 주세요."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("계정 정보가 포함되지 않은 http 또는 https URL만 사용할 수 있습니다.");
  if (url.href.length > 2048) throw new Error("URL은 2,048자 이내로 입력해 주세요.");
  url.hash = "";
  return url.href;
}
export function normalizeSourceUrl(value: string): string {
  const url = new URL(validatedSourceUrl(value));
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key) || ["fbclid", "gclid"].includes(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  url.pathname = url.pathname.replace(/\/+$/, "") || "/";
  return url.href;
}
