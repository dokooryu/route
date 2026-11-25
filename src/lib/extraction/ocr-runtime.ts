import { Worker } from "node:worker_threads";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../security/errors";
import type { OcrDocument, OcrInput } from "./ocr-types";
let active = false;
export async function recognizePostingImages(images: OcrInput[], signal: AbortSignal): Promise<OcrDocument[]> {
  if (active) throw new AppError("OCR_BUSY", "다른 이미지 공고를 분석 중입니다. 잠시 후 다시 시도하거나 직접 입력해 주세요.", 429);
  if (signal.aborted) throw new AppError("OCR_TIMEOUT", "이미지 분석 시간이 초과되었습니다. 직접 입력해 주세요.", 504);
  active = true;
  try {
    const langPath = join(process.cwd(), ".ocr-data");
    try { await Promise.all(["kor", "eng"].map(code => access(join(langPath, `${code}.traineddata.gz`)))); }
    catch { throw new AppError("OCR_NOT_READY", "이미지 인식 데이터가 준비되지 않았습니다. 서버에서 npm run prepare:ocr를 실행해 주세요.", 503); }
    return await new Promise<OcrDocument[]>((resolve, reject) => {
      // The outer worker also contains failures of Tesseract's nested worker.
      // Terminating it bounds initialization, image decoding, and recognition together.
      // Keep this native worker entry on disk; a bundled wrapper breaks nested Tesseract worker paths.
      const worker = Reflect.construct(Worker, [join(process.cwd(), "src/lib/extraction/ocr-worker.cjs"), {
        workerData: { images: images.slice(0, 3), langPath }, resourceLimits: { maxOldGenerationSizeMb: 384 },
      }]) as Worker;
      let settled = false;
      const finish = (error?: AppError, documents?: OcrDocument[]) => {
        if (settled) return;
        settled = true; signal.removeEventListener("abort", abort);
        void worker.terminate();
        if (error) reject(error); else resolve(documents ?? []);
      };
      const abort = () => finish(new AppError("OCR_TIMEOUT", "이미지 분석 시간이 초과되었습니다. 원본을 확인하거나 직접 입력해 주세요.", 504));
      worker.on("message", message => {
        if (message?.type !== 'deadline-note:ocr') return;
        if (message?.ok && Array.isArray(message.documents)) finish(undefined, message.documents);
        else { console.error("OCR worker initialization/recognition failed:", String(message.error ?? "unknown").slice(0, 240)); finish(new AppError("OCR_FAILED", "이미지를 선명하게 읽지 못했습니다. 원본을 확인하거나 직접 입력해 주세요.")); }
      });
      worker.once("error", () => finish(new AppError("OCR_FAILED", "이미지 인식에 실패했습니다. 원본을 확인하거나 직접 입력해 주세요.")));
      worker.once("exit", () => { if (!settled) finish(new AppError("OCR_FAILED", "이미지 인식이 중단되었습니다. 직접 입력해 주세요.")); });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  } finally { active = false; }
}
