import { isDate, isTime, seoulParts } from "../dates";
import type { DeadlineStatus } from "../model";
export interface Deadline { date: string | null; time: string | null; status: DeadlineStatus; warning?: string }
export const unknownDeadline = (): Deadline => ({ date: null, time: null, status: "unknown" });
export const rollingPattern = /상시\s*채용|채용\s*시\s*(?:마감|까지)|채용시까지|until\s+filled|open\s+until\s+filled/i;
export function parseStructuredDeadline(value: unknown): Deadline {
  if (typeof value !== "string") return unknownDeadline();
  const text = value.trim();
  if (rollingPattern.test(text)) return { date: null, time: null, status: "rolling" };
  if (isDate(text)) return { date: text, time: null, status: "scheduled" };
  const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i);
  if (!match || !isDate(match[1]) || !isTime(match[2]) || (match[3] && Number(match[3]) > 59)) return { ...unknownDeadline(), warning: "마감일 형식이 올바르지 않아 자동 입력하지 않았습니다." };
  if (!match[4]) return { date: match[1], time: null, status: "scheduled", warning: "마감 시간의 시간대가 명시되지 않았습니다. 시간을 원본에서 확인해 주세요." };
  const instant = new Date(text.replace(" ", "T"));
  if (Number.isNaN(instant.getTime())) return unknownDeadline();
  const seoul = seoulParts(instant);
  return { date: seoul.date, time: seoul.time, status: "scheduled" };
}
export interface HtmlDeadlineOptions { contextYear?: number; timeZone?: "Asia/Seoul" }
const datePattern = /(?<!\d)((?:19|20|21)\d{2}|'\d{2})\s*[.\-/년]\s*(\d{1,2})\s*[.\-/월]\s*(\d{1,2})\s*일?/g;
const rangePattern = /~|부터|\bto\b|\s+-\s+|-(?=\s*(?:19|20|21)\d{2}[.\-/])/i;
const deadlineLabel = /(?:서류\s*)?(?:접수|지원|모집|영입)\s*(?:마감|기간|기한)|서류\s*접수(?=\s*(?:[:：]|$))|마감\s*(?:일시|일|시간)?|deadline|closing\s+date|valid\s+through/i;
function dateFromMatch(match: RegExpMatchArray, options: HtmlDeadlineOptions): string | null {
  let year: number;
  if (match[1].startsWith("'")) {
    if (!options.contextYear || options.contextYear < 1900 || options.contextYear > 2199) return null;
    year = Math.floor(options.contextYear / 100) * 100 + Number(match[1].slice(1));
    if (Math.abs(year - options.contextYear) > 10) return null;
  } else year = Number(match[1]);
  const date = `${year}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  return isDate(date) ? date : null;
}
function extractTime(tail: string, options: HtmlDeadlineOptions): { time: string | null; warning?: string } {
  const match = tail.match(/^[.\s]*(?:\((?:[월화수목금토일](?:요일)?|Mon|Tue|Wed|Thu|Fri|Sat|Sun)\))?\s*\(?\s*(?:(오전|오후)\s*)?(\d{1,2})\s*(?::(\d{2})(?!\d)|시(?:\s*(\d{1,2})\s*분)?)/i);
  if (!match) return { time: null };
  let hour = Number(match[2]);
  if (match[1] && (hour < 1 || hour > 12)) hour = 99;
  else if (match[1] === "오후" && hour < 12) hour += 12;
  else if (match[1] === "오전" && hour === 12) hour = 0;
  const time = `${String(hour).padStart(2, "0")}:${(match[3] ?? match[4] ?? "00").padStart(2, "0")}`;
  if (!isTime(time)) return { time: null, warning: "마감 시간 형식이 올바르지 않아 비워 두었습니다." };
  const knownZone = options.timeZone === "Asia/Seoul" || /KST|한국\s*시간|Asia\/Seoul|UTC\+0?9(?::?00)?|GMT\+0?9(?::?00)?|\+09:00/i.test(tail);
  return knownZone ? { time } : { time: null, warning: "본문의 마감 시간에 시간대 표시가 없어 시간을 비워 두었습니다. 한국 시간인지 확인해 주세요." };
}
export function parseHtmlDeadline(text: string, options: HtmlDeadlineOptions = {}): Deadline {
  const normalized = text.normalize("NFKC").replace(/[’‘ʼ]/g, "'").replace(/[∼～〜–—]/g, "~");
  const lines = normalized.split(/\n/).map(line => line.trim()).filter(Boolean);
  const candidates: Deadline[] = [];
  let ambiguous = false;
  for (let i = 0; i < lines.length; i++) {
    const marker = deadlineLabel.exec(lines[i]);
    if (!marker || rollingPattern.test(lines[i])) continue;
    let section = lines[i].slice(marker.index, marker.index + 220);
    // Continue a range across block boundaries; never mistake its start for a deadline.
    for (let offset = 1; offset <= 3 && i + offset < lines.length; offset++) {
      const next = lines[i + offset];
      if (/^(?:게시일|면접|입사|근무시작|결과|합격|발표)/.test(next) || deadlineLabel.test(next)) break;
      const matches = [...section.matchAll(datePattern)];
      const needsDate = matches.length === 0;
      const unresolvedRange = matches.length === 1 && rangePattern.test(section.slice(matches[0].index! + matches[0][0].length));
      if (!(needsDate || unresolvedRange || /^\s*[~∼]/.test(next))) break;
      if (!/^[\s'\d~.(]/.test(next)) break;
      section += ` ${next.slice(0, 120)}`;
    }
    const matches = [...section.matchAll(datePattern)];
    if (!matches.length) continue;
    if (matches.length > 2) { ambiguous = true; continue; }
    const first = matches[0];
    const startDate = dateFromMatch(first, options);
    if (!startDate) continue;
    let date = startDate;
    let endIndex = first.index! + first[0].length;
    if (matches.length === 2) {
      const second = matches[1];
      if (!rangePattern.test(section.slice(endIndex, second.index)) && !/^\s*-\s*$/.test(section.slice(endIndex, second.index))) { ambiguous = true; continue; }
      const endDate = dateFromMatch(second, options);
      if (!endDate || endDate < startDate) { ambiguous = true; continue; }
      date = endDate; endIndex = second.index! + second[0].length;
    } else {
      const afterStart = section.slice(endIndex);
      const separator = rangePattern.exec(afterStart);
      if (separator) {
        const offset = endIndex + separator.index + separator[0].length;
        const end = section.slice(offset).match(/^\s*(\d{1,2})\s*[./月월-]\s*(\d{1,2})\s*일?/);
        if (!end) { ambiguous = true; continue; }
        const endDate = `${startDate.slice(0, 4)}-${end[1].padStart(2, "0")}-${end[2].padStart(2, "0")}`;
        // A shared year is explicit within one range. A year rollover must be written out.
        if (!isDate(endDate) || endDate < startDate) { ambiguous = true; continue; }
        date = endDate; endIndex = offset + end[0].length;
      }
    }
    const tail = section.slice(endIndex, endIndex + 65);
    const selected = matches.length === 2 ? matches[1] : first;
    const iso = section.slice(selected.index!).match(/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})/i);
    if (iso && date === dateFromMatch(selected, options)) { candidates.push(parseStructuredDeadline(iso[0])); continue; }
    candidates.push({ date, ...extractTime(tail, options), status: "scheduled" });
  }
  if (ambiguous) return { ...unknownDeadline(), warning: "접수기간의 종료일이 불완전하거나 여러 날짜가 발견되었습니다. 원본을 확인해 주세요." };
  const dates = new Set(candidates.map(candidate => candidate.date));
  const times = new Set(candidates.map(candidate => candidate.time).filter(Boolean));
  if (dates.size > 1 || times.size > 1) return { ...unknownDeadline(), warning: "서로 다른 마감일 또는 시간이 발견되었습니다. 원본을 확인해 직접 입력해 주세요." };
  if (candidates.length) {
    if (rollingPattern.test(normalized)) return { ...unknownDeadline(), warning: "상시채용 문구와 마감일이 함께 발견되었습니다. 마감 상태를 확인해 주세요." };
    return candidates.find(candidate => candidate.time) ?? candidates[0];
  }
  if (rollingPattern.test(normalized)) return { date: null, time: null, status: "rolling" };
  return unknownDeadline();
}
