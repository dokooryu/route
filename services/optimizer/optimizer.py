"""Exact deadline-constrained Branch & Bound for ROUTE (Python 3.11+).

Preparation can be split across days. Daily availability is a flexible budget,
not a fixed work shift. A missing deadline time excludes that entire date.
The module has no network, storage, Node.js, or third-party dependencies.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from functools import cmp_to_key
import json
import math
import re
import sys
from typing import Any, NoReturn

SAFE_INTEGER = 9_007_199_254_740_991
MINUTE = 60_000_000  # integer microseconds, avoiding timestamp float rounding
DAY = 86_400_000_000
SEOUL = timezone(timedelta(hours=9), "Asia/Seoul")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
MAX_INPUT_BYTES = 512 * 1024
DEFAULT_MAX_NODES = 1_000_000


class OptimizationError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def fail(message: str) -> NoReturn:
    raise OptimizationError("INVALID_INPUT", message)


def _number(value: Any, name: str) -> int | float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        fail(f"{name}은 올바른 숫자로 입력해 주세요.")
    try:
        finite = math.isfinite(value)
    except OverflowError:
        finite = False
    if not finite:
        fail(f"{name}은 유한한 숫자로 입력해 주세요.")
    return value


def _integer(value: Any, name: str, minimum: int = 0) -> int:
    value = _number(value, name)
    if value < minimum or value > SAFE_INTEGER or int(value) != value:
        fail(f"{name}은 {minimum} 이상의 안전한 정수로 입력해 주세요.")
    return int(value)


def _minutes(hours: Any, name: str, positive: bool = False) -> int:
    hours = _number(hours, name)
    try:
        value = hours * 60
        nearest = math.floor(value) if math.isfinite(value) else -1
        if nearest >= 0 and value - nearest >= 0.5:
            nearest += 1
    except (OverflowError, ValueError):
        nearest = -1
        value = 0
    if hours < 0 or nearest < (1 if positive else 0) or nearest > SAFE_INTEGER or abs(value - nearest) > 1e-7:
        fail(f"{name}은 1분 단위의 {'양수' if positive else '0 이상인 수'}로 입력해 주세요.")
    return nearest


def _text(value: Any, name: str, limit: int) -> str:
    if not isinstance(value, str) or not value or len(value) > limit or "\x00" in value:
        fail(f"{name} 형식을 확인해 주세요.")
    try:
        value.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        fail(f"{name} 형식을 확인해 주세요.")
    return value


def _id_key(value: str) -> bytes:
    # JS Array.sort compares UTF-16 code units; keep the same deterministic tie order.
    return value.encode("utf-16-be")


def _micros(value: datetime) -> int:
    delta = value.astimezone(timezone.utc) - EPOCH
    return delta.days * DAY + delta.seconds * 1_000_000 + delta.microseconds


def _now(value: Any) -> datetime:
    if not isinstance(value, str) or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})", value
    ):
        fail("계산 시각에 시간대가 포함된 ISO 날짜가 필요합니다.")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        local = parsed.astimezone(SEOUL)
    except (ValueError, OverflowError):
        fail("계산 시각이 올바르지 않습니다.")
    if local.year < 1900 or local.year > 2199:
        fail("계산 시각은 1900~2199년 범위여야 합니다.")
    return parsed


def _deadline(day: Any, clock: Any) -> datetime:
    if not isinstance(day, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
        fail("확정된 마감일이 필요합니다.")
    try:
        parsed = date.fromisoformat(day)
    except ValueError:
        fail("마감일이 올바르지 않습니다.")
    if not 1900 <= parsed.year <= 2199:
        fail("마감일은 1900~2199년 범위여야 합니다.")
    if clock is not None and (not isinstance(clock, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", clock)):
        fail("마감 시간이 올바르지 않습니다.")
    hour, minute = map(int, (clock if clock is not None else "00:00").split(":"))
    return datetime(parsed.year, parsed.month, parsed.day, hour, minute, tzinfo=SEOUL)


def optimize_jobs(candidates: Any, options: Any) -> dict[str, Any]:
    """Return an exact maximum-score feasible subset, or raise without a partial result."""
    if not isinstance(candidates, list) or not isinstance(options, dict):
        fail("비교 공고 목록과 계산 설정을 확인해 주세요.")
    if len(candidates) > 200:
        raise OptimizationError("SEARCH_LIMIT", "한 번에 비교하는 공고를 200개 이하로 줄여 주세요.")
    actual_now = _now(options.get("now"))
    instant = _micros(actual_now)
    rounded_now = -(-instant // MINUTE) * MINUTE
    local_now = actual_now.astimezone(SEOUL)
    day_start = _micros(local_now.replace(hour=0, minute=0, second=0, microsecond=0))
    daily = _minutes(options.get("dailyAvailableHours"), "하루 가용 시간")
    today = _minutes(options.get("todayRemainingHours"), "오늘 남은 시간")
    if daily > 1440 or today > 1440:
        fail("하루 가용 시간과 오늘 남은 시간은 24시간 이하여야 합니다.")
    limit = DEFAULT_MAX_NODES if options.get("maxNodes") is None else _integer(options["maxNodes"], "탐색 한도", 1)

    def capacity(deadline: int) -> int:
        if deadline <= rounded_now:
            return 0
        deadline_start = ((deadline + 9 * 60 * MINUTE) // DAY) * DAY - 9 * 60 * MINUTE
        if deadline_start == day_start:
            return min(today, (deadline - rounded_now) // MINUTE)
        full_days = (deadline_start - day_start) // DAY - 1
        return (min(today, max(0, (day_start + DAY - rounded_now) // MINUTE))
                + full_days * daily + min(daily, (deadline - deadline_start) // MINUTE))

    ids: set[str] = set()
    total_score = 0
    total_work = 0
    prepared: list[dict[str, Any]] = []
    for job in candidates:
        if not isinstance(job, dict):
            fail("공고 형식이 올바르지 않습니다.")
        identity = _text(job.get("id"), "공고 ID", 200)
        if identity in ids:
            fail("비교 공고 ID가 중복되었습니다.")
        ids.add(identity)
        _text(job.get("company"), "기업명", 160)
        _text(job.get("position"), "직무", 240)
        if "deadlineTime" not in job:
            fail("마감 시간이 없으면 null로 명시해 주세요.")
        deadline = _micros(_deadline(job.get("deadlineDate"), job["deadlineTime"]))
        work = _minutes(job.get("estimatedHours"), "준비 시간", True)
        total_work += work
        if total_work > SAFE_INTEGER:
            fail("준비 시간 합계가 너무 큽니다.")
        score = _integer(job.get("priorityScore"), "우선순위 점수")
        total_score += score
        if total_score > SAFE_INTEGER:
            fail("점수 합계가 너무 큽니다.")
        prepared.append({"id": identity, "deadlineDate": job["deadlineDate"], "deadlineTime": job["deadlineTime"],
                         "deadline": deadline, "minutes": work, "score": score, "capacity": capacity(deadline)})
    deadlines = sorted(prepared, key=lambda job: (job["deadline"], _id_key(job["id"])))

    def density_order(left: dict[str, Any], right: dict[str, Any]) -> int:
        # Sort only the branch order / relaxed bound. This never chooses the answer.
        difference = left["score"] * right["minutes"] - right["score"] * left["minutes"]
        if difference:
            return -1 if difference > 0 else 1
        return (_id_key(left["id"]) > _id_key(right["id"])) - (_id_key(left["id"]) < _id_key(right["id"]))

    search = sorted((job for job in prepared if job["deadline"] > instant and job["minutes"] <= job["capacity"] and job["score"] > 0), key=cmp_to_key(density_order))
    horizon = max((job["capacity"] for job in search), default=0)
    suffix = [0] * (len(search) + 1)
    for index in range(len(search) - 1, -1, -1):
        suffix[index] = suffix[index + 1] + search[index]["score"]
    best_score = 0
    best_minutes = 0
    best_ids: list[str] = []
    selected: set[str] = set()
    visited = 0
    pruned = 0

    def feasible() -> bool:
        required = 0
        for job in deadlines:
            if job["id"] in selected:
                required += job["minutes"]
            if required > job["capacity"]:
                return False
        return True

    def record(score: int, work: int) -> None:
        nonlocal best_score, best_minutes, best_ids
        if score < best_score or (score == best_score and work > best_minutes):
            return
        ordered = sorted(selected, key=_id_key)
        if (score > best_score or work < best_minutes
                or tuple(map(_id_key, ordered)) < tuple(map(_id_key, best_ids))):
            best_score, best_minutes, best_ids = score, work, ordered

    def upper_bound(index: int, work: int, score: int) -> int:
        remaining = horizon - work
        bound = score
        for position in range(index, len(search)):
            job = search[position]
            if remaining <= 0:
                break
            if job["minutes"] <= remaining:
                remaining -= job["minutes"]
                bound += job["score"]
            else:
                # Exact integer ceiling of the fractional-knapsack relaxation.
                bound += (job["score"] * remaining + job["minutes"] - 1) // job["minutes"]
                break
        return bound

    def visit(index: int, work: int, score: int) -> None:
        nonlocal visited, pruned
        visited += 1
        if visited > limit:
            raise OptimizationError("SEARCH_LIMIT", "정확한 계산을 위한 탐색 한도를 넘었습니다. 비교 공고 수를 줄여 다시 계산해 주세요.")
        record(score, work)
        if index == len(search):
            return
        optimistic = min(score + suffix[index], upper_bound(index, work, score))
        if optimistic < best_score or (optimistic == best_score and work >= best_minutes):
            pruned += 1
            return
        job = search[index]
        selected.add(job["id"])
        if feasible():
            visit(index + 1, work + job["minutes"], score + job["score"])
        else:
            pruned += 1
        selected.remove(job["id"])
        visit(index + 1, work, score)

    visit(0, 0, 0)
    recommended = set(best_ids)
    required = 0
    all_required = 0
    checkpoints: list[dict[str, Any]] = []
    for index, job in enumerate(deadlines):
        all_required += job["minutes"]
        if job["id"] in recommended:
            required += job["minutes"]
        if index + 1 < len(deadlines) and deadlines[index + 1]["deadline"] == job["deadline"]:
            continue
        checkpoints.append({"deadlineDate": job["deadlineDate"], "deadlineTime": job["deadlineTime"],
                            "capacityHours": job["capacity"] / 60, "requiredHours": required / 60,
                            "allRequiredHours": all_required / 60})
    excluded = [{"id": job["id"], "reason": "deadline-passed" if job["deadline"] <= instant else "insufficient-time" if job["minutes"] > job["capacity"] else "lower-total-score"}
                for job in prepared if job["id"] not in recommended]
    return {"recommendedIds": best_ids, "excluded": excluded, "totalScore": best_score,
            "totalHours": best_minutes / 60, "checkpoints": checkpoints,
            "stats": {"visitedNodes": visited, "prunedNodes": pruned}}


def _invalid_constant(_value: str) -> NoReturn:
    fail("JSON에는 유한한 숫자만 사용할 수 있습니다.")


def main() -> int:
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            fail("비교 요청이 너무 큽니다.")
        try:
            payload = json.loads(raw.decode("utf-8"), parse_constant=_invalid_constant)
        except (UnicodeDecodeError, ValueError, RecursionError):
            fail("올바른 UTF-8 JSON 요청이 필요합니다.")
        if not isinstance(payload, dict):
            fail("비교 요청의 형식을 확인해 주세요.")
        response = {"result": optimize_jobs(payload.get("candidates"), payload.get("options"))}
        status = 0
    except OptimizationError as error:
        response = {"error": {"code": error.code, "message": str(error)}}
        status = 0
    except Exception:
        response = {"error": {"code": "INTERNAL_ERROR", "message": "비교 계산 중 오류가 발생했습니다. 다시 시도해 주세요."}}
        sys.stderr.write("ROUTE Python optimizer failed.\n")
        status = 1
    sys.stdout.buffer.write((json.dumps(response, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8"))
    sys.stdout.buffer.flush()
    return status


if __name__ == "__main__":
    raise SystemExit(main())