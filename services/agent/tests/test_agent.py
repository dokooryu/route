from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.utils.function_calling import convert_to_openai_tool
from langchain_openai import ChatOpenAI

from app.agents import manager
from app.config import Settings
from app.main import create_app as build_app
from app.repositories.fixture import FixtureRepository
from app.schemas.event import JobDiscoveredEvent
from app.tools.posting import posting_tools

EVENT = {"event_type": "job_discovered", "job_id": "job_001", "user_id": "user_001"}
READ_NAMES = {"read_job_candidate", "read_original_jd", "read_user_profile"}


def create_app(*args, **kwargs):
    return build_app(*args, fixture_evaluation=True, **kwargs)


def offline_settings(api_key: str | None = "offline-placeholder") -> Settings:
    return Settings(
        _env_file=None,
        openai_api_key=api_key,
        openai_model="gpt-4.1-mini",
        langsmith_tracing=False,
    )


@pytest.mark.parametrize(
    "invalid",
    [
        {"event_type": "other"},
        {"job_id": "../../job_001"},
        {"user_id": ""},
        {"content": "원문"},
    ],
)
def test_agent_request_validation(invalid: dict[str, str]) -> None:
    with TestClient(create_app(offline_settings(None))) as client:
        response = client.post("/agent/run/legacy", json=EVENT | invalid)
    assert response.status_code == 422


def test_missing_api_key() -> None:
    with TestClient(create_app(offline_settings(None))) as client:
        response = client.post("/agent/run/legacy", json=EVENT)
    assert response.status_code == 503
    data = response.json()
    assert UUID(data["run_id"])
    assert data["status"] == "failed"
    assert data["final_response"] is None
    assert data["tool_calls"] == []
    assert data["elapsed_ms"] >= 0
    assert data["error"]["code"] == "CONFIGURATION_ERROR"
    assert "OPENAI_API_KEY" in data["error"]["message"]


def test_openai_deep_agent_builds_without_network() -> None:
    event = JobDiscoveredEvent.model_validate(EVENT)
    graph = manager.build_manager(offline_settings(), posting_tools(FixtureRepository(), event))
    assert "tools" in graph.get_graph().nodes


@pytest.mark.parametrize("read_sources", [True, False])
def test_deep_agent_with_fake_model(monkeypatch: pytest.MonkeyPatch, read_sources: bool) -> None:
    messages = []
    calls = [
        ("read_job_candidate", {"job_id": "job_001"}),
        ("read_original_jd", {"document_id": "doc_001"}),
        ("read_user_profile", {"user_id": "user_001"}),
    ]
    if read_sources:
        for index, (name, args) in enumerate(calls):
            messages.append(
                AIMessage(
                    content="", tool_calls=[{"name": name, "args": args, "id": f"call_{index}"}]
                )
            )
    messages.append(AIMessage(content="테스트 모델의 고정 응답"))
    replies = iter(messages)
    bind_tools = ChatOpenAI.bind_tools

    def check_tools(self, tools, **kwargs):
        assert {convert_to_openai_tool(tool)["function"]["name"] for tool in tools} == READ_NAMES
        return bind_tools(self, tools, **kwargs)

    def fake_generate(self, messages, **kwargs):
        assert "석사 이상" not in messages[1].text
        return ChatResult(generations=[ChatGeneration(message=next(replies))])

    monkeypatch.setattr(ChatOpenAI, "bind_tools", check_tools)
    monkeypatch.setattr(ChatOpenAI, "_generate", fake_generate)

    with TestClient(create_app(offline_settings())) as client:
        response = client.post("/agent/run/legacy", json=EVENT)
    result = response.json()
    if read_sources:
        assert response.status_code == 200, result
        assert result["status"] == "succeeded"
        assert result["final_response"] == "테스트 모델의 고정 응답"
        assert result["tool_calls"] == [name for name, _ in calls]
    else:
        assert response.status_code == 502, result
        assert result["tool_calls"] == []
        assert result["error"]["code"] == "MISSING_EVIDENCE"


@pytest.mark.live
def test_live_openai() -> None:
    settings = Settings()
    if not settings.openai_api_key or not settings.openai_model:
        pytest.skip("실제 OPENAI_API_KEY와 OPENAI_MODEL 설정이 필요합니다.")
    with TestClient(create_app(settings)) as client:
        response = client.post("/agent/run/legacy", json=EVENT)
    assert response.status_code == 200, response.json()
    result = response.json()
    assert READ_NAMES <= set(result["tool_calls"])
    assert "AI Research" in result["final_response"]
    assert "AI Platform Engineer" in result["final_response"]
