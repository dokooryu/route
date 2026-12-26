import type { NextConfig } from "next";
import { resolve } from "node:path";
import { careerRoutes } from "./src/lib/career-routes";
const config: NextConfig = {
  // Separate local demo instances so parallel sessions do not share Next's dev lock/cache.
  distDir: process.env.ROUTE_NEXT_DIST_DIR ?? ".next",
  poweredByHeader: false,
  outputFileTracingRoot: resolve(import.meta.dirname, "../.."),
  serverExternalPackages: ["cheerio", "sharp", "tesseract.js", "tesseract.js-core"],
  outputFileTracingIncludes: { "/api/analyze": [
    "./src/lib/extraction/ocr-worker.cjs", "./.ocr-data/*.gz",
    "../../node_modules/tesseract.js/**/*", "../../node_modules/tesseract.js-core/**/*",
  ], "/api/optimize": ["../../services/optimizer/optimizer.py"] },
  async redirects() {
    return [
      { source: "/agent-demo", destination: careerRoutes.review, permanent: true },
      ...Object.entries(careerRoutes).map(([section, destination]) => ({
        source: `/agent-demo/${section}`,
        destination,
        permanent: true,
      })),
    ];
  },
  async headers() {
    return [{ source: "/:path*", headers: [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "X-Frame-Options", value: "DENY" },
    ] }];
  },
};
export default config;
