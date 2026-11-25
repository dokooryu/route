"use client";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return <main className="error-page"><h1>화면을 불러오지 못했습니다.</h1><p>저장된 데이터는 브라우저에 보존되어 있습니다.</p><button className="button primary" onClick={reset}>다시 시도</button></main>;
}
