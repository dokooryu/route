from contextlib import contextmanager

from langchain_core.messages import AIMessage
from langchain_openai import ChatOpenAI
from langsmith import Client, tracing_context

from app.config import GPT6_OUTPUT_DEFAULTS, Settings, gpt6_variant
from app.paid_access import active_paid_access, openai_http_clients


class ModelOutputError(RuntimeError):
    def __init__(self, code: str, detail: str, *, incomplete_tool_call: bool):
        super().__init__(detail)
        self.code = code
        self.incomplete_tool_call = incomplete_tool_call


def check_model_output(message: AIMessage) -> None:
    metadata = message.response_metadata
    status = metadata.get("status")
    items = message.content if isinstance(message.content, list) else ()
    partial_tool = bool(message.invalid_tool_calls) or any(
        isinstance(item, dict)
        and item.get("type") == "function_call"
        and item.get("status") in {"in_progress", "incomplete"}
        for item in items
    )
    details = metadata.get("incomplete_details") or {}
    if details.get("reason") == "max_output_tokens" or metadata.get("finish_reason") == "length":
        code, detail = "MODEL_OUTPUT_TRUNCATED", "모델 응답이 생성 토큰 한도에서 잘렸습니다."
    elif status in {"incomplete", "failed", "cancelled"}:
        code, detail = "MODEL_RESPONSE_INCOMPLETE", "모델 공급자가 불완전한 응답을 반환했습니다."
    elif partial_tool:
        code, detail = "MODEL_TOOL_CALL_INCOMPLETE", "모델 도구 호출 인자가 완성되지 않았습니다."
    else:
        return
    if partial_tool and code != "MODEL_TOOL_CALL_INCOMPLETE":
        detail += " 도구 호출도 완성되지 않았습니다."
    raise ModelOutputError(code, detail, incomplete_tool_call=partial_tool)


def make_chat_model(settings: Settings) -> ChatOpenAI:
    settings.check_model_effort()
    model = (settings.openai_model or "").strip()
    effort = settings.openai_reasoning_effort
    http_client, http_async_client = openai_http_clients()
    return ChatOpenAI(
        model=model,
        api_key=settings.openai_api_key,
        use_responses_api=True,
        output_version="responses/v1",
        store=False,
        service_tier="default",
        reasoning={"effort": effort} if model.startswith("gpt-6") else None,
        include=["reasoning.encrypted_content"]
        if model.startswith("gpt-6") and effort != "none"
        else None,
        max_tokens=settings.openai_max_output_tokens
        or GPT6_OUTPUT_DEFAULTS.get(gpt6_variant(model), 4096),
        timeout=settings.agent_timeout_seconds,
        max_retries=0,
        http_client=http_client,
        http_async_client=http_async_client,
    )


def missing_model_settings(settings: Settings, *, needs_openai: bool = True) -> list[str]:
    missing = []
    if needs_openai:
        if not settings.openai_api_key or not settings.openai_api_key.get_secret_value().strip():
            missing.append("OPENAI_API_KEY")
        if not settings.openai_model or not settings.openai_model.strip():
            missing.append("OPENAI_MODEL")
    if settings.langsmith_tracing and (
        not settings.langsmith_api_key or not settings.langsmith_api_key.get_secret_value().strip()
    ):
        missing.append("LANGSMITH_API_KEY")
    return missing


@contextmanager
def model_tracing(settings: Settings):
    client = None
    enabled = settings.langsmith_tracing and active_paid_access.get() is not None
    if enabled and settings.langsmith_api_key:
        client = Client(
            api_key=settings.langsmith_api_key.get_secret_value(),
            hide_inputs=True,
            hide_outputs=True,
            hide_metadata=True,
        )
    with tracing_context(
        enabled=enabled,
        client=client,
        project_name=settings.langsmith_project,
    ):
        yield
