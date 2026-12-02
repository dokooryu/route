"use client";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return <main className="error-page"><h1>화면을 불러오지 못했습니다.</h1><p>잠시 후 다시 시도하거나 페이지를 다시 열어 주세요.</p><button className="button primary" onClick={reset}>다시 시도</button></main>;
}
