import { optimizeJobs } from "./solver";
self.onmessage = (event: MessageEvent) => {
  try {
    const { candidates, options } = event.data;
    const result = optimizeJobs(candidates, { ...options, now: new Date(options.now) });
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "비교 계산에 실패했습니다." });
  }
};
export {};