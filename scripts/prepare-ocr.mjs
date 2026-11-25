import { copyFile, mkdir, access } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
const require = createRequire(import.meta.url);
const target = join(process.cwd(), ".ocr-data");
await mkdir(target, { recursive: true });
for (const code of ["kor", "eng"]) {
  const base = dirname(require.resolve(`@tesseract.js-data/${code}`));
  let source = join(base, "4.0.0_best_int", `${code}.traineddata.gz`);
  try { await access(source); } catch { source = join(base, "4.0.0", `${code}.traineddata.gz`); }
  await copyFile(source, join(target, `${code}.traineddata.gz`));
}
console.log("Local Korean/English OCR data prepared. Runtime does not download models.");
