import { ChevronLeft, ChevronRight } from "lucide-react";
import { calendarDays, dateLabel } from "@/lib/dates";
import type { Job } from "@/lib/model";

export function CompactCalendar({ year, month, today, jobs, onMonth, onToday, onDay }: {
  year: number;
  month: number;
  today: string;
  jobs: Job[];
  onMonth: (delta: number) => void;
  onToday: () => void;
  onDay: (date: string) => void;
}) {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    if (job.deadlineStatus === "scheduled" && job.deadlineDate) {
      counts.set(job.deadlineDate, (counts.get(job.deadlineDate) ?? 0) + 1);
    }
  }
  const prefix = `${year}-${String(month + 1).padStart(2, "0")}`;
  return <section className="calendar-card compact-calendar" aria-label="지원 캘린더 미리보기">
    <div className="calendar-toolbar">
      <h2 aria-live="polite">{year}년 <strong>{month + 1}월</strong></h2>
      <div className="month-navigation">
        <button className="today-button" onClick={onToday}>오늘</button>
        <button className="icon-button" aria-label="이전 달" onClick={() => onMonth(-1)}><ChevronLeft size={18}/></button>
        <button className="icon-button" aria-label="다음 달" onClick={() => onMonth(1)}><ChevronRight size={18}/></button>
      </div>
    </div>
    <div className="calendar-weekdays" aria-hidden="true">
      {["일", "월", "화", "수", "목", "금", "토"].map(day => <div key={day}>{day}</div>)}
    </div>
    <div className="calendar-grid">
      {calendarDays(year, month).map(date => {
        const count = counts.get(date) ?? 0;
        return <button type="button" key={date} className="compact-calendar-day"
          data-outside={!date.startsWith(prefix)} aria-current={date === today ? "date" : undefined}
          aria-label={`${dateLabel(date)} 마감 ${count}건 · 일정 보기`} onClick={() => onDay(date)}>
          <span>{Number(date.slice(-2))}</span>
          {count > 0 && <i className="compact-calendar-dot" aria-hidden="true"/>}
        </button>;
      })}
    </div>
  </section>;
}
