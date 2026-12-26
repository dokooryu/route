"use client";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Job } from "@/lib/model";
import { calendarDays, daysUntil } from "@/lib/dates";
export function Calendar({ year, month, today, selected, jobs, selectedIds, onToggleSelection, onMonth, onToday, onDay, onJob, readOnly = false }: {
  year: number; month: number; today: string; selected: string; jobs: Job[];
  selectedIds: string[]; onToggleSelection: (id: string) => void;
  onMonth: (delta: number) => void; onToday: () => void;
  onDay: (day: string) => void; onJob: (job: Job) => void;
  readOnly?: boolean;
}) {
  const days = calendarDays(year, month);
  const monthPrefix = `${year}-${String(month + 1).padStart(2, "0")}`;
  return (
    <section className="calendar-card" aria-label="지원 마감 캘린더">
      <div className="calendar-toolbar">
        <h2>{year}년 <strong>{month + 1}월</strong></h2>
        <div className="month-navigation"><button className="today-button" onClick={onToday}>오늘</button><button className="icon-button" onClick={() => onMonth(-1)} aria-label="이전 달"><ChevronLeft size={18}/></button><button className="icon-button" onClick={() => onMonth(1)} aria-label="다음 달"><ChevronRight size={18}/></button></div>
      </div>
      <div className="calendar-scroll">
        <div className="calendar-weekdays">{["일", "월", "화", "수", "목", "금", "토"].map((day, index) => <div className={index === 0 ? "sunday" : index === 6 ? "saturday" : ""} key={day}>{day}</div>)}</div>
        <div className="calendar-grid">{days.map((day, index) => {
          const entries = jobs.filter(job => job.deadlineStatus === "scheduled" && job.deadlineDate === day).sort((a, b) => (a.deadlineTime ?? "99:99").localeCompare(b.deadlineTime ?? "99:99"));
          return <div className={`calendar-cell ${day.startsWith(monthPrefix) ? "" : "outside"} ${day === selected ? "selected" : ""}`} key={day}>
            <button className={`day-number ${day === today ? "is-today" : ""} ${index % 7 === 0 ? "sunday" : index % 7 === 6 ? "saturday" : ""}`} onClick={() => onDay(day)} aria-label={`${day} 일정 보기`} aria-pressed={day === selected}><span>{Number(day.slice(-2))}</span></button>
            <div className="day-events">{entries.slice(0, 2).map(job => <div className={`calendar-event-row ${selectedIds.includes(job.id) ? "is-selected" : ""}`} key={job.id}>{!readOnly && <input className="calendar-checkbox" type="checkbox" checked={selectedIds.includes(job.id)} onChange={() => onToggleSelection(job.id)} aria-label={`${job.company} ${job.position} 비교 선택`}/>}<button className={`calendar-event ${daysUntil(day, today) < 0 ? "past" : daysUntil(day, today) <= 3 ? "urgent" : ""}`} key={job.id} onClick={() => onJob(job)} title={`${job.company} · ${job.position}${job.deadlineTime ? ` ${job.deadlineTime}` : " · 시간 미기재"}`}><b>{job.company}</b><span>{job.deadlineTime ?? "시간 미기재"}</span></button></div>)}{entries.length > 2 && <button className="more-events" onClick={() => onDay(day)}>+{entries.length - 2}개 더 보기</button>}</div>
          </div>;
        })}</div>
      </div>
    </section>
  );
}
