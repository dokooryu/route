import type { Job } from "@/lib/model";
import { daysUntil, seoulToday } from "@/lib/dates";
import type { OptimizationResult } from "@/lib/optimization/solver";
export interface ResultSnapshot { result: OptimizationResult; jobs: Job[]; calculatedAt: string; fingerprint: string }
const hours = (value: number) => `${Number(value.toFixed(2))}시간`;
const reasonLabels = {
  "deadline-passed": "계산 기준 시각에 이미 마감되었습니다.",
  "insufficient-time": "이 공고만 준비해도 마감까지 가용 시간이 부족합니다.",
  "lower-total-score": "총점을 최대화하는 조합에서 제외되었습니다. 동점이면 준비 시간이 짧은 조합을 택합니다.",
};
export function ComparisonResults({ snapshot, stale }: { snapshot: ResultSnapshot; stale: boolean }) {
  const { result, jobs } = snapshot;
  const chosen = new Set(result.recommendedIds);
  const today = seoulToday(new Date(snapshot.calculatedAt));
  return <section className="comparison-results" aria-label="비교 결과">
    <div className="comparison-heading"><h2>비교 결과</h2><span className="badge scheduled">비교 대상 내 최적해</span></div>
    {stale && <p className="alert warning" role="status">이전 계산 결과입니다. 데이터가 변경되어 다시 비교해야 합니다.</p>}
    <p className="comparison-note">전체 공고가 아닌 비교한 {jobs.length}개 공고 안에서의 최적 조합입니다. {new Date(snapshot.calculatedAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })} 기준</p>
    <div className="comparison-summary"><div><span>총 점수</span><strong>{result.totalScore}<small>점</small></strong></div><div><span>총 필요 준비 시간</span><strong>{hours(result.totalHours)}</strong></div><div><span>추천 공고</span><strong>{chosen.size}<small>개 / {jobs.length}개</small></strong></div></div>
    <section aria-label="추천 지원 조합" className="comparison-recommendation"><h3>추천 지원 조합</h3>{jobs.filter(job => chosen.has(job.id)).length ? <ul>{jobs.filter(job => chosen.has(job.id)).map(job => <li key={job.id}><strong>{job.company}</strong><span>{job.position}</span><span>{hours(job.estimatedHours!)} · {job.priorityScore}점</span></li>)}</ul> : <p className="comparison-note">주어진 가용 시간과 점수에서 추천할 공고가 없습니다.</p>}</section>
    <h3>비교한 전체 공고</h3>
    <div className="comparison-table-scroll"><table className="comparison-table"><thead><tr><th scope="col">공고</th><th scope="col">마감 · D-day</th><th scope="col">준비 시간</th><th scope="col">점수</th><th scope="col">결과</th></tr></thead><tbody>{jobs.map(job => {
      const days = daysUntil(job.deadlineDate!, today);
      return <tr key={job.id}><td><strong>{job.company}</strong><small>{job.position}</small></td><td>{job.deadlineDate} {job.deadlineTime ?? "시간 미기재"}<small>{days < 0 ? `D+${-days}` : days === 0 ? "D-DAY" : `D-${days}`}</small></td><td>{hours(job.estimatedHours!)}</td><td>{job.priorityScore}</td><td><span className={`badge ${chosen.has(job.id) ? "scheduled" : "closed"}`}>{chosen.has(job.id) ? "추천" : "제외"}</span></td></tr>;
    })}</tbody></table></div>
    <section aria-label="제외된 공고" className="comparison-exclusions"><h3>제외된 공고</h3>{result.excluded.length ? <ul>{result.excluded.map(item => {
      const job = jobs.find(job => job.id === item.id)!;
      return <li key={item.id}><strong>{job.company} · {job.position}</strong><p>{item.reason === "deadline-passed" && job.deadlineTime === null && job.deadlineDate === today ? "마감 시간이 없어 당일을 제외하면 준비할 시간이 없습니다. 원본의 마감 시간을 확인해 주세요." : reasonLabels[item.reason]}</p></li>;
    })}</ul> : <p className="comparison-note">모든 비교 공고를 준비할 수 있습니다.</p>}</section>
    <h3>마감별 누적 시간</h3><p className="comparison-note">각 마감까지의 전체 준비량과 추천 조합의 준비량을 가용 시간과 비교합니다.</p>
    <div className="comparison-table-scroll"><table className="comparison-table"><thead><tr><th scope="col">마감 (한국 시간)</th><th scope="col">누적 가용 시간</th><th scope="col">전체 필요 시간</th><th scope="col">추천 조합 필요 시간</th></tr></thead><tbody>{result.checkpoints.map(point => <tr key={`${point.deadlineDate}-${point.deadlineTime}`}><td>{point.deadlineDate} {point.deadlineTime ?? "당일 제외"}</td><td>{hours(point.capacityHours)}</td><td>{hours(point.allRequiredHours)}</td><td>{hours(point.requiredHours)}</td></tr>)}</tbody></table></div>
  </section>;
}