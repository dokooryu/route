"""Conservative status signals from explicit recruiting language."""

import re
from datetime import date

DATE = re.compile(r"(?<!\d)(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})(?!\d)")
RANGE = re.compile(
    DATE.pattern + r"(?:\s*일)?\s*(?:\([^)]{1,5}\))?\s*[~～–]\s*"
    r"(?:(\d{4})\s*[-./년]\s*)?(\d{1,2})\s*[-./월]\s*(\d{1,2})(?!\d)"
)
APPLICATION_LABEL = re.compile(
    r"^(?:서류\s*)?(?:(?:지원서?|접수|모집|채용)\s*(?:기간|접수|마감(?:일|기한)?)|"
    r"마감(?:일|기한)|application deadline|deadline)\s*(?:[:：]|$|(?=\d))",
    re.I,
)
CLOSED_LINE = re.compile(
    r"^(?:(?:모집|채용|접수|지원)(?:이|가)?\s*(?:종료|마감)(?:되었습니다|됐습니다|됨)?|"
    r"applications (?:are )?closed)[.!。]?$",
    re.I,
)
ROLLING = re.compile(
    r"상시\s*(?:채용|모집|접수)|채용\s*시\s*마감|rolling (?:basis|applications)", re.I
)


def application_range(text: str) -> tuple[date, date] | None:
    match = RANGE.search(text)
    if not match:
        return None
    year, month, day, end_year, end_month, end_day = match.groups()
    try:
        start = date(int(year), int(month), int(day))
        end = date(int(end_year or year), int(end_month), int(end_day))
    except ValueError:
        return None
    return (start, end) if end >= start else None


def application_dates(text: str) -> set[date]:
    """Parse only an explicit date or the endpoint of a same-year range."""
    if RANGE.search(text):
        dates = application_range(text)
        return {dates[1]} if dates else set()
    try:
        return {date(*map(int, match.groups())) for match in DATE.finditer(text)}
    except ValueError:
        return set()


def recruitment_signal(text: str, today: date) -> tuple[str, date | None, str | None]:
    lines = [" ".join(line.lstrip("-*# ").split()) for line in text.splitlines() if line.strip()]
    dates = {}
    closed = None
    rolling = None
    for index, line in enumerate(lines):
        if CLOSED_LINE.fullmatch(line):
            closed = line
        if ROLLING.search(line) and len(line) < 180:
            rolling = line
        if APPLICATION_LABEL.match(line):
            snippet = line
            if index + 1 < len(lines) and not DATE.search(line) and DATE.match(lines[index + 1]):
                snippet += " " + lines[index + 1]
            for day in application_dates(snippet):
                dates[day] = snippet
    if len(dates) > 1 or (closed and (rolling or any(day >= today for day in dates))):
        return "conflicting_status_evidence", None, closed or next(iter(dates.values()))
    if closed:
        return "explicit_closed_claim", None, closed
    if dates:
        day, quote = next(iter(dates.items()))
        window = application_range(quote)
        if day < today:
            status = "past_deadline_evidence"
        elif window and window[0] <= today:
            status = "dated_open_window"
        elif window:
            status = "future_open_window"
        else:
            status = "deadline_not_passed"
        return status, day, quote
    if rolling:
        return "rolling_claim", None, rolling
    return "unknown", None, None
