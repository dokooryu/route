"""The transport boundary for the explicitly approved, single-use test stages."""

import asyncio
import json
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from time import perf_counter

import httpx
from langgraph.config import get_config

from app.config import (
    EXPANDED_SEARCH_LIMITS,
    GPT6_OUTPUT_DEFAULTS,
    PAID_SEARCH_LIMITS,
    PAID_TEST_EFFORT,
    PAID_TEST_MODEL,
)

WEB_STAGES = ("web", "web-expanded")
STAGES = ("tool", "corpus", *WEB_STAGES, "public-jd")
TOOL_OUTPUT_LIMIT = 768
TAVILY_CREDIT_USD = 0.01
MAX_MODEL_TOKEN_USD = 0.50 / 1_000_000


def stage_limits(stage: str) -> dict[str, int]:
    return EXPANDED_SEARCH_LIMITS if stage == "web-expanded" else PAID_SEARCH_LIMITS


class PaidAccessError(RuntimeError):
    pass


def count(value) -> int | None:
    return value if type(value) is int and value >= 0 else None


@dataclass
class PaidAccess:
    stage: str
    write: Callable[[dict], None]
    model_calls: int = 0
    search_calls: int = 0
    extract_calls: int = 0
    continue_after_truncation: bool = False
    failed: str | None = None
    openai_usage: list[dict] = field(default_factory=list)
    tavily_credits: list[int | None] = field(default_factory=list)
    extract_credits: list[int | None] = field(default_factory=list)
    serial: asyncio.Lock = field(default_factory=asyncio.Lock)

    def estimated_cost(self) -> float | None:
        credits = self.measured_search_credits()
        if self.model_calls != len(self.openai_usage) or credits is None:
            return None
        cost = credits * TAVILY_CREDIT_USD
        for row in self.openai_usage:
            inputs, outputs = row["input_tokens"], row["output_tokens"]
            if inputs is None or outputs is None:
                return None
            cached = min(row["cached_input_tokens"] or 0, inputs)
            written = min(row["cache_write_tokens"] or 0, inputs - cached)
            cost += (
                (inputs - cached - written) * 0.10
                + cached * 0.01
                + written * 0.125
                + outputs * 0.50
            ) / 1_000_000
        return cost

    def measured_search_credits(self) -> int | None:
        rows = self.tavily_credits + self.extract_credits
        if self.search_calls != len(self.tavily_credits) or self.extract_calls != len(
            self.extract_credits
        ):
            return None
        return None if any(credit is None for credit in rows) else sum(rows)

    def fail(self, code: str) -> None:
        if self.failed is None:
            self.failed = code
            self.write({"event": "failure", "code": code})

    def begin(self, provider: str) -> int:
        if self.failed:
            raise PaidAccessError(self.failed)
        if provider == "openai":
            if self.model_calls >= (
                1 if self.stage == "tool" else stage_limits(self.stage)["search_max_model_calls"]
            ):
                raise PaidAccessError("model_call_budget")
            self.model_calls += 1
            number = self.model_calls
        elif provider == "tavily_extract":
            if self.stage not in WEB_STAGES:
                raise PaidAccessError("web_stage_required")
            self.extract_calls += 1
            number = self.extract_calls
        else:
            if self.stage not in WEB_STAGES:
                raise PaidAccessError("web_stage_required")
            if self.search_calls >= stage_limits(self.stage)["search_max_queries"]:
                raise PaidAccessError("query_budget")
            self.search_calls += 1
            number = self.search_calls
        self.write({"event": "request", "provider": provider, "number": number})
        return number


active_paid_access: ContextVar[PaidAccess | None] = ContextVar("route_paid_access", default=None)


def require_paid_access() -> PaidAccess:
    access = active_paid_access.get()
    if access is None:
        raise PaidAccessError("paid_stage_approval_required")
    if access.failed:
        raise PaidAccessError(access.failed)
    return access


def mark_paid_failure(code: str) -> None:
    if access := active_paid_access.get():
        if code == "model_output_truncated" and access.continue_after_truncation:
            return
        access.fail(code)


def before_openai(request: httpx.Request) -> None:
    access = require_paid_access()
    if str(request.url) != "https://api.openai.com/v1/responses" or request.method != "POST":
        raise PaidAccessError("openai_responses_endpoint_required")
    payload = json.loads(request.content)
    cap = TOOL_OUTPUT_LIMIT if access.stage == "tool" else GPT6_OUTPUT_DEFAULTS[PAID_TEST_MODEL]
    requested = count(payload.get("max_output_tokens"))
    if (
        payload.get("model") != PAID_TEST_MODEL
        or payload.get("reasoning") != {"effort": PAID_TEST_EFFORT}
        or requested is None
        or not 16 <= requested <= cap
        or payload.get("stream")
        or payload.get("background")
        or payload.get("store") is not False
        or payload.get("service_tier") != "default"
        or any(tool.get("type") != "function" for tool in payload.get("tools", ()))
    ):
        raise PaidAccessError("openai_request_outside_approved_policy")
    request.extensions["route_call"] = access.begin("openai")
    request.extensions["route_started"] = perf_counter()
    try:
        metadata = get_config().get("metadata") or {}
    except RuntimeError:
        metadata = {}
    request.extensions["route_trace"] = {
        key: metadata[key]
        for key in ("route_agent_stage", "route_assessment_id", "route_job_id")
        if key in metadata
    }


def record_openai(response: httpx.Response) -> None:
    access = active_paid_access.get()
    if access is None:
        return
    try:
        payload = response.json()
    except ValueError:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}
    usage = payload.get("usage") or {}
    input_details = usage.get("input_tokens_details") or {}
    output_details = usage.get("output_tokens_details") or {}
    actual = {
        "input_tokens": count(usage.get("input_tokens")),
        "output_tokens": count(usage.get("output_tokens")),
        "cached_input_tokens": count(input_details.get("cached_tokens")),
        "cache_write_tokens": count(input_details.get("cache_write_tokens")),
        "reasoning_tokens": count(output_details.get("reasoning_tokens")),
    }
    access.openai_usage.append(actual)
    status = payload.get("status")
    incomplete = (payload.get("incomplete_details") or {}).get("reason")
    error = payload.get("error") or {}
    access.write(
        {
            "event": "response",
            "provider": "openai",
            "number": response.request.extensions["route_call"],
            "http_status": response.status_code,
            "request_id": response.headers.get("x-request-id"),
            "elapsed_ms": round(
                (perf_counter() - response.request.extensions["route_started"]) * 1000, 2
            ),
            "status": status,
            "incomplete_reason": incomplete,
            "error_code": error.get("code"),
            "error_type": error.get("type"),
            "error_param": error.get("param"),
            "usage": actual,
            **response.request.extensions.get("route_trace", {}),
        }
    )
    if not response.is_success:
        access.fail(f"openai_http_{response.status_code}")
    elif payload.get("model") != PAID_TEST_MODEL and not str(payload.get("model")).startswith(
        f"{PAID_TEST_MODEL}-"
    ):
        access.fail("openai_response_model_mismatch")
    elif status != "completed" and not (
        access.continue_after_truncation
        and status == "incomplete" and incomplete == "max_output_tokens"
        and actual["input_tokens"] is not None and actual["output_tokens"] is not None
    ):
        access.fail("openai_response_incomplete")
    elif actual["input_tokens"] is None or actual["output_tokens"] is None:
        access.fail("openai_usage_unavailable")


def after_openai(response: httpx.Response) -> None:
    response.read()
    record_openai(response)


async def before_openai_async(request: httpx.Request) -> None:
    before_openai(request)


async def after_openai_async(response: httpx.Response) -> None:
    await response.aread()
    record_openai(response)


def openai_http_clients() -> tuple[httpx.Client, httpx.AsyncClient]:
    return (
        httpx.Client(event_hooks={"request": [before_openai], "response": [after_openai]}),
        httpx.AsyncClient(
            event_hooks={"request": [before_openai_async], "response": [after_openai_async]}
        ),
    )
