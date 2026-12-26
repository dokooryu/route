import process from "node:process";

function configuredOrigin(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local))
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("APP_ORIGIN must be an HTTPS origin (HTTP is allowed for localhost).");
  }
  return url.origin;
}
function vercelOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(`https://${value}`);
    return url.hostname.endsWith(".vercel.app") && url.host === value.toLowerCase()
      && !url.username && !url.password && !url.port && url.pathname === "/" && !url.search && !url.hash
      ? url.origin : null;
  } catch { return null; }
}

/** Server-only: node:process keeps deployment origins out of the client bundle. */
export function requestOrigin(request: Request): string {
  // Read at request time; the same container image can serve different deployments.
  const environment = process.env;
  const explicit = environment["APP_ORIGIN"]?.trim();
  if (explicit) return configuredOrigin(explicit);

  const requestUrl = new URL(request.url);
  const requestHost = request.headers.get("host") ?? requestUrl.host;
  if (environment["VERCEL"] === "1") {
    const deployment = vercelOrigin(environment["VERCEL_URL"]);
    const production = vercelOrigin(environment["VERCEL_PROJECT_PRODUCTION_URL"]);
    const trusted = [deployment, production].filter((origin): origin is string => origin !== null);
    const matched = trusted.find(origin => new URL(origin).host === requestHost.toLowerCase());
    if (matched) return matched;
    if (deployment) return deployment;
    if (production) return production;
  }
  // Keep local Host support; never trust forwarded host/protocol headers.
  return new URL(`${requestUrl.protocol}//${requestHost}`).origin;
}
