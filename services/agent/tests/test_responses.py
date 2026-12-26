import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.utils.function_calling import convert_to_openai_tool
from langchain_openai import ChatOpenAI
from pydantic import ValidationError
from scripted_model import personalize, verify

from app import search_budget
from app.agents.evaluation import AgentManager
from app.agents.model import make_chat_model
from app.config import Settings
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.event import AgentEvent
from app.schemas.workspace import PostingInput
from app.search import SearchLedger, SearchRequest, SearchSession
from app.search_benchmark import GOLD, run_policy
from app.search_provider import Capture, CorpusProvider, Hit


def function(name, args, *, raw=False, status="completed"):
    if name == "search_web" and not raw:
        args = {"source_intent": "discover public sources for the user goal", **args}
    return {
        "type": "function_call",
        "name": name,
        "arguments": args if raw else json.dumps(args),
        "id": f"fc_{name}",
        "call_id": f"call_{name}",
        "status": status,
    }


async def transport_session(monkeypatch, settings, replies, execute):
    requests = []

    def respond(request):
        payload = json.loads(request.content)
        reply = replies[len(requests)]
        requests.append((request.url.path, payload))
        return httpx.Response(
            200,
            json={
                "id": f"resp_{len(requests)}",
                "object": "response",
                "created_at": 0,
                "model": settings.openai_model,
                "status": "completed",
                "incomplete_details": None,
                "text": None,
                "service_tier": "default",
                "parallel_tool_calls": True,
                "usage": {
                    "input_tokens": 75,
                    "output_tokens": 25,
                    "total_tokens": 100,
                    "input_tokens_details": {"cached_tokens": 15},
                    "output_tokens_details": {"reasoning_tokens": 18},
                },
                **reply,
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        monkeypatch.setattr(
            "app.agents.model.openai_http_clients",
            lambda: (httpx.Client(transport=httpx.MockTransport(respond)), client),
        )
        monkeypatch.setattr(
            "app.agents.model.ChatOpenAI",
            lambda **params: ChatOpenAI(
                **params,
                base_url="https://mock-model.invalid/v1",
            ),
        )
        result = await execute()
    return result, requests


@pytest.mark.parametrize(
    ("name", "effort", "cap"),
    [
        ("gpt-6.2-sol", "medium", 4096),
        ("gpt-6-luna", "none", 8192),
        ("gpt-6.1-terra", "none", 4096),
        ("gpt-6.3-astra", "xhigh", 6144),
    ],
)
def test_model_defaults_and_reasoning_parameters(name, effort, cap):
    settings = Settings(
        _env_file=None,
        openai_model=name,
        openai_reasoning_effort=effort,
        openai_api_key="mock-only",
    )
    model = make_chat_model(settings)
    assert model.use_responses_api and model.output_version == "responses/v1"
    assert model.reasoning == {"effort": effort} and model.max_tokens == cap
    assert Settings(_env_file=None).openai_model == "gpt-6-luna"
    assert Settings(_env_file=None).openai_reasoning_effort == "medium"


@pytest.mark.parametrize("name", ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.2-sol-snapshot"])
def test_none_is_rejected_for_models_requiring_reasoning(name):
    with pytest.raises(ValidationError, match="OPENAI_REASONING_EFFORT=none") as error:
        Settings(
            _env_file=None,
            openai_model=name,
            openai_reasoning_effort="none",
            openai_api_key="private-test-sentinel",
        )
    assert "private-test-sentinel" not in str(error.value)


def test_responses_search_tool_round_trip_and_measured_budget(monkeypatch):
    settings = Settings(_env_file=None, openai_api_key="mock-only", openai_max_output_tokens=4098)
    session = SearchSession(
        settings, SearchRequest(live=True), CorpusProvider(), {}, [], [], AsyncMock()
    )
    reasoning = {
        "type": "reasoning",
        "id": "rs_mock",
        "summary": [],
        "encrypted_content": "opaque-mock",
    }
    first = function("search_web", {"query": "healthcare", "strategy": "KEYWORD", "reason": "mock"})
    second = function("SearchStop", {"reason": "fixture complete"})

    async def execute():
        return await session.adaptive(make_chat_model(settings))

    run, requests = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {"output": [reasoning, first]},
                {"output": [second]},
            ],
            execute,
        )
    )
    assert run.status == "completed" and run.queries == 1 and run.candidates
    assert (run.input_tokens, run.output_tokens, run.tokens) == (150, 50, 200)
    assert (run.cached_input_tokens, run.reasoning_tokens) == (30, 36)
    for path, body in requests:
        assert path == "/v1/responses" and body["max_output_tokens"] == 4098
        assert body["reasoning"] == {"effort": "medium"} and body["store"] is False
        assert "max_completion_tokens" not in body and "previous_response_id" not in body
    replay = requests[1][1]["input"]
    assert any(item.get("encrypted_content") == "opaque-mock" for item in replay)
    assert any(
        item.get("type") == "function_call_output" and item["call_id"] == "call_search_web"
        for item in replay
    )


def test_model_source_conditions_reach_provider_and_search_trace(monkeypatch):
    calls = []

    class Provider:
        async def search(self, query, limit, *, include_domains=None, exclude_domains=None):
            calls.append((query, limit, include_domains, exclude_domains))
            return [
                Hit(
                    url="https://careers.new-employer.example/roles/agent",
                    title="AI Agent Engineer",
                )
            ]

        async def fetch(self, hit):
            raise AssertionError(f"Unexpected fetch: {hit.url}")

    settings = Settings(_env_file=None, openai_api_key="mock-only")
    session = SearchSession(settings, SearchRequest(live=True), Provider(), {}, [], [], AsyncMock())
    selected = {
        "query": "AI Agent Engineer",
        "strategy": "SOURCE_SWITCH",
        "reason": "Focus on a promising employer source found during discovery.",
        "source_intent": "focus on the newly observed employer careers source",
        "include_domains": ["careers.new-employer.example"],
        "exclude_domains": ["repeated-board.example"],
    }

    async def execute():
        return await session.adaptive(make_chat_model(settings))

    run, requests = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {"output": [function("search_web", selected)]},
                {"output": [function("SearchStop", {"reason": "source targeted"})]},
            ],
            execute,
        )
    )
    assert run.queries == 1 and run.candidates
    assert calls == [
        (
            "AI Agent Engineer",
            settings.search_results_per_query,
            ["careers.new-employer.example"],
            ["repeated-board.example"],
        )
    ]
    step = next(item for item in run.steps if item["tool"] == "search_web")
    assert step["source_intent"] == selected["source_intent"]
    assert step["include_domains"] == selected["include_domains"]
    assert step["exclude_domains"] == selected["exclude_domains"]
    assert step["query_changed"] is None and step["source_conditions_changed"] is None
    search_tool = next(item for item in requests[0][1]["tools"] if item.get("name") == "search_web")
    properties = search_tool["parameters"]["properties"]
    assert {"source_intent", "include_domains", "exclude_domains"} <= set(properties)


def test_responses_budget_replays_six_measured_turns_without_reserving_ciphertext_bytes(
    monkeypatch,
):
    settings = Settings(_env_file=None, openai_api_key="mock-only", openai_max_output_tokens=3072)
    profile = {"education": "학사 졸업", "skills": ["Python"], "preferred_roles": ["플랫폼 개발"]}
    session = SearchSession(
        settings,
        SearchRequest(keywords=["AI", "개발"], industries=["의료", "제조"], live=True),
        CorpusProvider(),
        profile,
        ["https://jobs.example.test/phase2_01"],
        [],
        AsyncMock(return_value=("eligible", "fixture", None)),
    )

    def search(query, strategy, turn):
        call = function("search_web", {"query": query, "strategy": strategy, "reason": "fixture"})
        call.update(id=f"fc_{turn}", call_id=f"call_{turn}")
        return call

    actions = [
        function("read_user_profile", {}),
        search("Python 플랫폼 개발 AI 의료 제조 채용", "PROFILE_REVERSE", 2),
        function("fetch_job_page", {"candidate_id": "job_3"}),
        search("제조 플랫폼 개발 Python 백엔드 채용 스마트팩토리", "SPECIALIZE", 4),
        function("verify_job_candidate", {"candidate_id": "job_3"}),
        search("의료 데이터 플랫폼 개발 Python 백엔드 채용 데이터 엔지니어", "SPECIALIZE", 6),
    ]
    # Usage is from stage two. Large opaque values are synthetic and never leave MockTransport.
    usage = [
        (677, 57, 0),
        (861, 127, 29),
        (1684, 185, 22),
        (2074, 168, 41),
        (2652, 191, 25),
        (3133, 207, 83),
    ]
    replies = []
    for index, (action, (received, generated, reasoned)) in enumerate(
        zip(actions, usage, strict=True)
    ):
        replies.append(
            {
                "output": [
                    {
                        "type": "reasoning",
                        "id": f"rs_{index}",
                        "summary": [],
                        "encrypted_content": "opaque-fixture-" * 350,
                    },
                    action,
                ],
                "usage": {
                    "input_tokens": received,
                    "output_tokens": generated,
                    "total_tokens": received + generated,
                    "output_tokens_details": {"reasoning_tokens": reasoned},
                },
            }
        )
    replies.append({"output": [function("SearchStop", {"reason": "fixture complete"})]})

    old_reservations = []
    estimate_input = search_budget.estimate_request_input

    def compare_estimates(request, output_limit):
        payload = [request.system_message, *request.messages]
        tools = [convert_to_openai_tool(tool) for tool in request.tools]
        old_reservations.append(len(str((payload, tools)).encode()) + output_limit + 128)
        return estimate_input(request, output_limit)

    monkeypatch.setattr(search_budget, "estimate_request_input", compare_estimates)

    async def execute():
        return await session.adaptive(make_chat_model(settings))

    run, requests = asyncio.run(transport_session(monkeypatch, settings, replies, execute))
    assert len(requests) == 7 and run.status == "completed" and run.queries == 3
    already_used = 0
    for legacy_reservation, (received, generated, _) in zip(
        old_reservations[:6], usage, strict=True
    ):
        assert already_used + legacy_reservation <= 60000
        already_used += received + generated
    last = run.model_budget_events[-2]
    assert last["cumulative_actual_tokens"] == 12016
    assert last["remaining_tokens_before_reservation"] == 47984
    assert old_reservations[-1] > 47984 > last["total_reserved_tokens"]
    assert last["reserved_output_tokens"] == 3072 and last["block_reason"] is None
    assert run.tokens == 12116
    assert sum("encrypted_content" in item for item in requests[-1][1]["input"]) == 6


def test_web_handoff_spends_reserved_call_and_preserves_full_source(monkeypatch, tmp_path):
    settings = Settings(_env_file=None, openai_api_key="mock-only", search_max_model_calls=5)
    provider = CorpusProvider()
    url = "https://careers.kakao.com/jobs/test"
    snippet = "회사 소개 " * 180 + "\n신입 공고, 학사 졸업예정 지원 가능"
    jd = "공식 공고 내용\n" * 250 + "필수 조건의 마지막 근거"
    monkeypatch.setattr(
        provider, "search", AsyncMock(return_value=[Hit(url=url, title="신입", snippet=snippet)])
    )
    monkeypatch.setattr(
        provider,
        "fetch",
        AsyncMock(
            return_value=Capture(
                status="ok",
                requested_url=url,
                posting=PostingInput(source_url=url, documents=[{"text": jd}]),
            )
        ),
    )

    async def verify_full(item):
        assert item.capture.posting.documents[0].text == jd
        budget = search_budget.active_budget.get()
        reservation = budget.reserve(120, 100, 128)
        budget.settle(reservation, (90, 10))
        return "eligible", "fixture evidence checked", None

    session = SearchSession(
        settings,
        SearchRequest(live=True),
        provider,
        {
            "preferred_career_levels": ["신입"],
            "graduation_status": "expected",
            "experience": ["private-employer 2년"],
        },
        [],
        [],
        verify_full,
        official_domains={"careers.kakao.com"},
    )

    async def execute():
        return await session.adaptive(make_chat_model(settings))

    run, requests = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {"output": [function("read_user_profile", {})]},
                {
                    "output": [
                        function(
                            "search_web",
                            {"query": "신입 AI", "strategy": "SPECIALIZE", "reason": "fixture"},
                        )
                    ]
                },
                {"output": [function("fetch_job_page", {"candidate_id": "job_1"})]},
            ],
            execute,
        )
    )
    assert len(requests) == 3 and run.model_calls == 4
    assert run.status == "completed" and run.candidates["job_1"].outcome == "eligible"
    assert run.verifications == run.queries == run.pages == 1
    assert any(
        event.get("block_reason") == "verification_reserve" for event in run.model_budget_events
    )
    planner = json.dumps(requests, ensure_ascii=False)
    assert "졸업예정 지원 가능" in planner and "private-employer" not in planner
    assert "필수 조건의 마지막 근거" not in planner and snippet not in planner
    ledger = SearchLedger(RunHistory(tmp_path / "search.sqlite3"))
    ledger.save(run)
    [saved] = ledger.records()
    assert saved.candidates["job_1"].snippet == snippet
    assert saved.candidates["job_1"].capture.posting.documents[0].text == jd
    fragment = session.evidence("job_1", 0, len(jd) - 16)
    assert (
        fragment["evidence"].endswith("필수 조건의 마지막 근거") and fragment["next_offset"] is None
    )


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        ("incomplete", "model_output_truncated"),
        ("completed", "model_tool_call_incomplete"),
    ],
)
def test_invalid_responses_tool_is_recorded_and_never_called(monkeypatch, status, expected):
    settings = Settings(_env_file=None, openai_api_key="mock-only")
    provider = CorpusProvider()
    search = AsyncMock()
    monkeypatch.setattr(provider, "search", search)
    session = SearchSession(settings, SearchRequest(live=True), provider, {}, [], [], AsyncMock())
    malformed = function("search_web", '{"query":', raw=True)

    async def execute():
        return await session.adaptive(make_chat_model(settings))

    run, calls = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {
                    "status": status,
                    "incomplete_details": {"reason": "max_output_tokens"}
                    if status == "incomplete"
                    else None,
                    "output": [malformed],
                }
            ],
            execute,
        )
    )
    search.assert_not_awaited()
    assert len(calls) == 1 and run.status == "partial" and run.stop_reason == expected
    assert run.tokens == 100 and run.model_issues[0]["incomplete_tool_call"]


def test_manager_truncation_fails_assessment_without_running_partial_task(monkeypatch):
    settings = Settings(_env_file=None, openai_api_key="mock-only")
    repo = FixtureRepository()
    job = repo.read_job_candidate("phase2_08")
    profile = repo.read_user_profile("phase2_bachelor")
    manager = AgentManager(settings, repo, RunHistory(None))
    partial_task = function(
        "task",
        {"description": "verify", "subagent_type": "verification"},
        status="in_progress",
    )

    async def execute():
        return await manager.run(
            AgentEvent(event_type="job_discovered", job_id=job.job_id, user_id=profile.user_id)
        )

    result, requests = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {
                    "status": "incomplete",
                    "incomplete_details": {"reason": "max_output_tokens"},
                    "output": [partial_task],
                }
            ],
            execute,
        )
    )

    assert len(requests) == 1
    assert result.status == "failed"
    assert result.error and result.error.code == "MODEL_OUTPUT_TRUNCATED"
    assert result.decision.action == "hold"
    assert result.verification is None and result.personalization is None
    assert result.tool_calls == []
    assert all(source.document_id == "platform_summary" for source in result.sources)


def test_responses_static_plan_uses_common_model_and_structured_output(monkeypatch):
    settings = Settings(
        _env_file=None,
        openai_api_key="mock-only",
        openai_model="gpt-6-luna",
        openai_reasoning_effort="none",
        search_max_queries=10,
    )
    sample = json.loads(GOLD.read_text(encoding="utf-8"))["bachelor"]

    async def execute():
        return await run_policy("static", settings, sample, True)

    run, [(path, body)] = asyncio.run(
        transport_session(
            monkeypatch,
            settings,
            [
                {"output": [function("StaticQueries", {"queries": ["의료", "제조"]})]},
            ],
            execute,
        )
    )
    assert run.queries == 2 and run.model_calls == 1
    assert path == "/v1/responses" and body["max_output_tokens"] == 8192
    assert body["reasoning"] == {"effort": "none"}
    assert '"max_queries": 10' in json.dumps(body["input"], ensure_ascii=False).replace('\\"', '"')


def test_responses_manager_verification_and_personal_tools(monkeypatch):
    settings = Settings(_env_file=None, openai_api_key="mock-only")
    repo = FixtureRepository()
    job = repo.read_job_candidate("phase2_08")
    profile = repo.read_user_profile("phase2_bachelor")
    _, verification = verify(
        [
            HumanMessage(content=job.model_dump_json()),
            AIMessage(
                content="", tool_calls=[{"name": "read_official_jd", "args": {}, "id": "dummy"}]
            ),
        ]
    )
    _, personal = personalize(
        [
            HumanMessage(
                content="VERIFICATION\n"
                + json.dumps(verification)
                + "\nUSER_PROFILE\n"
                + profile.model_dump_json(exclude={"user_id"})
            )
        ]
    )
    manager = AgentManager(settings, repo, RunHistory(None))
    session = SearchSession(
        settings, SearchRequest(live=True), CorpusProvider(), {}, [], [], AsyncMock()
    )
    result = None

    async def execute():
        async def verify_candidate():
            nonlocal result
            result = await manager.run(
                AgentEvent(event_type="job_discovered", job_id=job.job_id, user_id=profile.user_id)
            )
            return "fixture verification finished"

        return await session.execute(verify_candidate)

    tools = [
        function("task", {"description": "verify", "subagent_type": "verification"}),
        function("read_official_jd", {"document_id": job.document_id}),
        function("VerificationResult", verification),
        function("task", {"description": "personal", "subagent_type": "personal"}),
        function("PersonalizationResult", personal),
        function(
            "DecisionProposal", {"action": "recommend", "role_ids": ["api"], "reason": "fixture"}
        ),
    ]
    tools[3].update(id="fc_task_personal", call_id="call_task_personal")
    run, requests = asyncio.run(
        transport_session(monkeypatch, settings, [{"output": [tool]} for tool in tools], execute)
    )
    assert result.error is None and result.decision.action == "recommend"
    assert result.verification and result.personalization
    assert len(requests) == len(tools) and all(path == "/v1/responses" for path, _ in requests)
    assert result.token_usage["gpt-6-luna"]["output_token_details"]["reasoning"] == 108
    assert (run.model_calls, run.tokens, run.reasoning_tokens, run.cached_input_tokens) == (
        6,
        600,
        108,
        90,
    )
