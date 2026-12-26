import json
import re
from contextvars import ContextVar
from dataclasses import dataclass, field

from langchain.agents.middleware import wrap_model_call
from langchain.agents.structured_output import StructuredOutputError
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.utils.function_calling import convert_to_openai_tool

from app.agents.model import ModelOutputError, check_model_output
from app.paid_access import (
    PaidAccessError,
    active_paid_access,
    count,
    mark_paid_failure,
    require_paid_access,
)


class SearchLimit(RuntimeError):
    pass


class VerificationReserve(SearchLimit):
    """The planner must hand off while the shared budget has room for assessment."""


@dataclass
class ModelBudget:
    max_calls: int
    max_tokens: int
    calls: int = 0
    usage_records: int = 0
    tokens: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int | None = None
    cached_input_tokens: int | None = None
    issues: list[dict] = field(default_factory=list)
    events: list[dict] = field(default_factory=list)
    stop: str | None = None
    measured: bool = True
    verification_tokens: int = 0
    verification_calls: int = 0

    def record(self, event: dict) -> None:
        self.events.append(event)
        if access := active_paid_access.get():
            access.write(event)

    def reserve(self, input_tokens: int, output_tokens: int, margin: int) -> int:
        estimate = input_tokens + output_tokens + margin
        remaining = max(0, self.max_tokens - self.tokens)
        if self.stop is None:
            if self.calls >= self.max_calls:
                self.stop = "model_call_budget"
        handoff = (
            self.stop is None
            and not in_verification.get()
            and self.verification_calls > 0
            and remaining > 0
            and (
                estimate > remaining - self.verification_tokens
                or self.calls >= self.max_calls - self.verification_calls
            )
        )
        if self.stop is None and not handoff and estimate > remaining:
            self.stop = "token_budget"
        block = "verification_reserve" if handoff else self.stop
        self.record(
            {
                "event": "model_budget_reservation",
                "next_call": self.calls + 1,
                "cumulative_actual_tokens": self.input_tokens + self.output_tokens,
                "estimated_input_tokens": input_tokens,
                "reserved_output_tokens": output_tokens,
                "safety_margin_tokens": margin,
                "total_reserved_tokens": estimate,
                "remaining_tokens_before_reservation": remaining,
                "block_reason": block,
            }
        )
        if self.stop:
            raise SearchLimit(self.stop)
        if handoff:
            raise VerificationReserve(block)
        self.calls += 1
        self.tokens += estimate
        return estimate

    def settle(
        self,
        estimate: int,
        actual: tuple[int, int] | None,
        *,
        reasoning_tokens: int | None = None,
        cached_input_tokens: int | None = None,
    ) -> None:
        if actual is None:
            self.measured = False
        else:
            received, generated = actual
            first = self.usage_records == 0
            self.usage_records += 1
            self.input_tokens += received
            self.output_tokens += generated
            self.reasoning_tokens = (
                (self.reasoning_tokens or 0) + reasoning_tokens
                if reasoning_tokens is not None and (first or self.reasoning_tokens is not None)
                else None
            )
            self.cached_input_tokens = (
                (self.cached_input_tokens or 0) + cached_input_tokens
                if cached_input_tokens is not None
                and (first or self.cached_input_tokens is not None)
                else None
            )
            self.tokens += received + generated - estimate
            if self.tokens > self.max_tokens and self.stop is None:
                self.stop = "token_budget"
        self.record(
            {
                "event": "model_budget_settlement",
                "released_reservation_tokens": estimate if actual is not None else 0,
                "charged_actual_tokens": sum(actual) if actual is not None else None,
                "cumulative_actual_tokens": self.input_tokens + self.output_tokens,
                "remaining_tokens": max(0, self.max_tokens - self.tokens),
                "block_reason": self.stop,
            }
        )


active_budget: ContextVar[ModelBudget | None] = ContextVar("route_search_budget", default=None)
in_verification: ContextVar[bool] = ContextVar("route_in_verification", default=False)


def token_detail(details: dict, key: str) -> int | None:
    values = [details[name] for name in (key, f"priority_{key}", f"flex_{key}") if name in details]
    return sum(values) if values else None


def text_tokens(text: str) -> int:
    """Estimate text locally without downloading a tokenizer vocabulary."""
    remaining, groups = re.subn(r"[A-Za-z ]{3}", "", text)
    for char in remaining:
        if "\uac00" <= char <= "\ud7a3" or "\u3400" <= char <= "\u9fff":
            groups += 2
        else:
            groups += len(char.encode())
    return groups


def value_tokens(value) -> int:
    return text_tokens(
        value
        if isinstance(value, str)
        else json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    )


def message_tokens(message: BaseMessage, output_limit: int) -> int:
    if not isinstance(message, AIMessage):
        return 12 + value_tokens(message.content)

    blocks = message.content if isinstance(message.content, list) else [message.content]
    reasoning_tokens = 0
    if any(isinstance(block, dict) and block.get("type") == "reasoning" for block in blocks):
        # Responses replays the reasoning item. Its ciphertext length is a transport detail.
        previous_usage = (message.usage_metadata or {}).get("output_token_details") or {}
        measured = token_detail(previous_usage, "reasoning")
        reasoning_tokens = measured if measured is not None else output_limit

    calls = message.tool_calls
    call_ids = {call.get("id") for call in calls if call.get("id")}
    content = [
        block
        for block in blocks
        if not isinstance(block, dict)
        or (
            block.get("type") != "reasoning"
            and not (
                block.get("type") in {"function_call", "tool_call"}
                and (block.get("call_id") or block.get("id")) in call_ids
            )
        )
    ]
    return 12 + sum(map(value_tokens, content)) + sum(map(value_tokens, calls)) + reasoning_tokens


def estimate_request_input(request, output_limit: int) -> int:
    messages = [request.system_message, *request.messages]
    tools = [convert_to_openai_tool(tool) for tool in request.tools]
    return sum(message_tokens(item, output_limit) for item in messages if item is not None) + sum(
        map(value_tokens, tools)
    )


@wrap_model_call
async def enforce_search_budget(request, handler):
    if access := active_paid_access.get():
        async with access.serial:
            require_paid_access()
            return await run_budgeted_model(request, handler)
    return await run_budgeted_model(request, handler)


async def run_budgeted_model(request, handler):
    budget = active_budget.get()
    estimate = 0
    if budget is not None:
        output_limit = getattr(request.model, "max_tokens", None) or 1100
        input_estimate = estimate_request_input(request, output_limit)
        # Leave room for provider framing and variation in the text estimate.
        margin = 128 + (input_estimate + 4) // 5
        estimate = budget.reserve(input_estimate, output_limit, margin)
        request = request.override(
            model_settings={**request.model_settings, "max_tokens": output_limit}
        )
    try:
        response = await handler(request)
    except StructuredOutputError as exc:
        if budget is not None:
            settle_model_usage(budget, estimate, [exc.ai_message])
        raise
    except BaseException as exc:
        if budget is not None:
            budget.settle(estimate, None)
        if not isinstance(exc, PaidAccessError):
            mark_paid_failure(f"openai_{type(exc).__name__}")
        raise
    messages = [message for message in response.result if isinstance(message, AIMessage)]
    if budget is not None:
        settle_model_usage(budget, estimate, messages)
    for message in messages:
        try:
            check_model_output(message)
        except ModelOutputError as exc:
            mark_paid_failure(exc.code.lower())
            if budget is not None:
                budget.issues.append(
                    {
                        "code": exc.code,
                        "detail": str(exc),
                        "incomplete_tool_call": exc.incomplete_tool_call,
                    }
                )
            raise
    if access := active_paid_access.get():
        if access.failed:
            raise PaidAccessError(access.failed)
        if budget and budget.stop:
            access.fail(budget.stop)
            raise SearchLimit(budget.stop)
    return response


def settle_model_usage(budget: ModelBudget, estimate: int, messages: list[AIMessage]) -> None:
    usage = [message.usage_metadata for message in messages]
    if usage and all(
        item and all(count(item.get(key)) is not None for key in ("input_tokens", "output_tokens"))
        for item in usage
    ):
        reasoning = [
            token_detail(item.get("output_token_details", {}), "reasoning") for item in usage
        ]
        cached = [token_detail(item.get("input_token_details", {}), "cache_read") for item in usage]
        budget.settle(
            estimate,
            (
                sum(item["input_tokens"] for item in usage),
                sum(item["output_tokens"] for item in usage),
            ),
            reasoning_tokens=sum(reasoning) if None not in reasoning else None,
            cached_input_tokens=sum(cached) if None not in cached else None,
        )
    else:
        budget.settle(estimate, None)
        mark_paid_failure("openai_usage_unavailable")
