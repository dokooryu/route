const { parentPort, workerData } = require("node:worker_threads");
const { dirname } = require("node:path");
const sharp = require("sharp");
const { createWorker, OEM, PSM } = require("tesseract.js");
const MAX_PIXELS = 24_000_000;
const MAX_TILES = 8;
(async () => {
  let engine;
  try {
    engine = await createWorker("kor+eng", OEM.LSTM_ONLY, {
      workerPath: require.resolve("tesseract.js/src/worker-script/node/index.js"),
      corePath: dirname(require.resolve("tesseract.js-core/package.json")),
      langPath: workerData.langPath, gzip: true, cacheMethod: "none", errorHandler: () => {},
    });
    await engine.setParameters({ tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: "200" });
    const documents = [];
    let tileCount = 0;
    for (const image of workerData.images) {
      if (tileCount >= MAX_TILES) break;
      const input = Buffer.from(image.body);
      const options = { limitInputPixels: MAX_PIXELS, failOn: "warning", pages: 1 };
      const metadata = await sharp(input, options).metadata();
      if (!["png", "jpeg", "webp", "gif"].includes(metadata.format) || !metadata.width || !metadata.height
          || metadata.width > 8000 || metadata.height > 30000 || metadata.width * metadata.height > MAX_PIXELS) continue;
      if (metadata.width < 250 || metadata.height < 160) continue;
      const lines = [];
      const confidences = [];
      let top = 0;
      while (top < metadata.height && tileCount < MAX_TILES) {
        const height = Math.min(1800, metadata.height - top);
        const buffer = await sharp(input, options).extract({ left: 0, top, width: metadata.width, height })
          .resize({ width: Math.min(1700, Math.max(1200, metadata.width * 2)) })
          .flatten({ background: "#fff" }).grayscale().normalize().png().toBuffer();
        await engine.setParameters({ tessedit_pageseg_mode: PSM.AUTO });
        let { data } = await engine.recognize(buffer, {}, { text: true, blocks: true });
        if (data.confidence < 75 || !/(?:채용|모집|마감|접수)/.test(data.text)) {
          // Large poster lettering is often excluded as artwork in automatic layout mode.
          await engine.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
          const binary = await sharp(input, options).extract({ left: 0, top, width: metadata.width, height })
            .resize({ width: Math.min(1700, Math.max(1200, metadata.width * 2)) }).flatten({ background: "#fff" })
            .grayscale().threshold(130).png().toBuffer();
          const fallback = await engine.recognize(binary, {}, { text: true, blocks: true });
          if (/(?:채용|모집|마감|접수)/.test(fallback.data.text) || fallback.data.confidence > data.confidence) data = fallback.data;
        }
        confidences.push(data.confidence);
        for (const block of data.blocks ?? []) for (const paragraph of block.paragraphs ?? []) for (const line of paragraph.lines ?? []) {
          const text = line.text.replace(/\s+/g, " ").trim().slice(0, 500);
          if (!text) continue;
          const numbers = line.words.filter(word => /\d/.test(word.text));
          lines.push({ text, confidence: line.confidence,
            numericConfidence: numbers.length ? Math.min(...numbers.map(word => word.confidence)) : 100 });
        }
        tileCount++;
        if (top + height >= metadata.height) { top = metadata.height; break; }
        top += height - 100; // overlap avoids losing a date split at a tile boundary
      }
      documents.push({ imageUrl: image.url, lines: lines.slice(0, 600),
        confidence: confidences.length ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length) : 0,
        truncated: top < metadata.height });
    }
    parentPort.postMessage({ type: "deadline-note:ocr", ok: true, documents });
  } catch (error) { console.error("OCR worker error:", String(error?.message ?? error).slice(0, 240)); parentPort.postMessage({ type: "deadline-note:ocr", ok: false, error: String(error?.message ?? error).slice(0, 240) }); }
  finally { if (engine) await engine.terminate(); parentPort.close(); }
})();
