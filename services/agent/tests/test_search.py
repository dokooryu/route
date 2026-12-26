import asyncio
import json
import time
from datetime import UTC, datetime
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI
from test_demo import answer, build_demo, headers

from app.config import Settings
from app.paid_access import PaidAccess, PaidAccessError, active_paid_access, require_paid_access
from app.repositories.history import RunHistory
from app.schemas.job import SourceProvenance, SourceRedirect
from app.schemas.workspace import PostingInput
from app.search import (
    Finding,
    SEARCH_PROMPT,
    SearchLimit,
    SearchLedger,
    SearchRequest,
    SearchRun,
    SearchSession,
    search_reference_message,
)
from app.search_benchmark import GOLD, compare, verify_in_corpus
from app.search_budget import ModelBudget, VerificationReserve
from app.search_offline import offline_model
from app.search_provider import (
    Capture,
    CorpusProvider,
    Hit,
    PublisherIdentity,
    SourceError,
    TavilyProvider,
    extracted_body_error,
    normalize_source_domains,
    request_json,
)


def state_until_ready(client):
    for _ in range(350):
        runs = client.get("/demo/search").json()["runs"]
        if runs and runs[0]["status"] != "running":
            return runs[0]
        time.sleep(0.04)
    pytest.fail("Search did not end")


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (None, "EXTRACT_BODY_EMPTY"),
        ("", "EXTRACT_BODY_EMPTY"),
        ("short", "EXTRACT_BODY_TOO_SHORT"),
        ("x" * 300, "EXTRACT_JD_SECTIONS_MISSING"),
        ("x" * 40_001, "EXTRACT_BODY_TOO_LONG"),
    ],
)
def test_extracted_body_error_distinguishes_unusable_text(text, expected):
    assert extracted_body_error(text) == expected


def test_extracted_body_error_accepts_korean_jd_sections():
    text = "x" * 300 + " \uc774\ub7f0 \ubd84 " + "\ub2f4\ub2f9 \uc5c5\ubb34"
    assert extracted_body_error(text) is None


def test_extracted_body_error_accepts_narrative_korean_jd_sections():
    text = (
        """
    현업 담당자와 업무 과정을 살펴 AI 에이전트가 도울 수 있는 일을 찾고,
    시제품을 만들어 실제 업무에서 효과를 검증합니다.
    React로 화면을 구현해 보신 분
    Git으로 변경 사항을 검토해 보신 분
    동시성 문제를 이해하시는 분
    """
        + " 추가 안내" * 35
    )
    assert extracted_body_error(text) is None


def test_offline_search_discovers_hidden_role_then_approval_uses_existing_calendar(
    tmp_path, monkeypatch
):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    owner = headers(settings)
    with TestClient(app, headers=owner) as client:
        result = client.post("/demo/search", json={"keywords": ["AI", "개발"]})
        assert result.status_code == 202
        run = state_until_ready(client)
        assert run["mode"] == "offline"
        assert run["model_calls"] > 5
        assert run["stop_reason"] != "search_execution_error", run
        assert any(step.get("strategy") == "SOURCE_SWITCH" for step in run["steps"])
        assert any("Hidden Opportunity" in step.get("signals", []) for step in run["steps"])
        assert any(
            note["signal"] == "Eligibility Mismatch"
            for step in run["steps"]
            for note in step.get("observations", [])
        )
        assert any(step.get("duplicates") for step in run["steps"])
        hidden = next(item for item in run["candidates"] if item["url"].endswith("phase2_08"))
        assert hidden["parent"] and hidden["outcome"] == "eligible", run
        assert client.get("/demo/state").json()["jobs"] == []
        assert answer(client, hidden["assessment_id"]).json()["status"] == "completed"
        assert client.get("/demo/state").json()["jobs"][0]["position"] == "API 개발"
        with TestClient(app, headers=headers(settings)) as other:
            assert other.get("/demo/search").json()["runs"] == []
            assert answer(other, hidden["assessment_id"]).status_code == 404


def test_search_opportunity_can_be_rejected_and_real_mode_is_guarded(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        assert client.post("/demo/search", json={"live": True}).status_code == 503
        assert client.post("/demo/search", json={"keywords": ["의료"]}).status_code == 202
        result = state_until_ready(client)
        candidate = next(item for item in result["candidates"] if item["outcome"] == "eligible")
        assert answer(client, candidate["assessment_id"], "reject").json()["status"] == "rejected"
        assert client.get("/demo/state").json()["jobs"] == []


def run_local(profile, *, keywords=(), industries=(), **overrides):
    settings = Settings(_env_file=None, **overrides)

    async def verify(item):
        return await verify_in_corpus(item, profile)

    request = SearchRequest(keywords=list(keywords), industries=list(industries))
    session = SearchSession(settings, request, CorpusProvider(), profile, [], [], verify)
    return asyncio.run(session.adaptive(offline_model()))


def test_search_follows_source_failure_and_industry_gap():
    run = run_local({"education": "학사"}, keywords=["cloud"], industries=["의료"])
    queries = [step for step in run.steps if step["tool"] == "search_web"]
    failure = next(i for i, step in enumerate(run.steps) if step.get("status") == "source_failure")
    reformulation = next(
        i for i, step in enumerate(run.steps) if step.get("query") == "Cloud Infrastructure"
    )
    assert failure < reformulation
    assert queries[1]["strategy"] == "SOURCE_SWITCH"
    assert any(step["strategy"] == "EXPLORE" and step["query"] == "의료" for step in queries)
    assert len({host.source for host in run.candidates.values() if host.outcome == "eligible"}) == 1


def test_search_changes_with_profile_and_stops_when_no_results():
    own = run_local({"education": "학사", "preferred_roles": ["의료"]})
    other = run_local({"education": "학사", "preferred_roles": ["제조"]})
    for run, role in [(own, "의료"), (other, "제조")]:
        first = next(step for step in run.steps if step["tool"] == "search_web")
        assert first["query"] == role
        assert first["strategy"] == "PROFILE_REVERSE"
        assert first["hypothesis"]
    empty = run_local({}, keywords=["no-index-match"])
    assert empty.stop_reason == "no_results"
    assert empty.queries == 1 and not empty.candidates


def test_search_plan_receives_seoul_reference_date_and_separates_publication_from_deadline():
    reference = search_reference_message(datetime(2026, 12, 21, 15, 30, tzinfo=UTC))
    assert "Reference date: 2026-12-22" in reference
    assert "2026-12-22T00:30+09:00" in reference
    assert "timezone: Asia/Seoul" in reference
    assert "published_date" in SEARCH_PROMPT
    assert "not an application deadline" in SEARCH_PROMPT
    assert "current calendar year or a recent publish date" in SEARCH_PROMPT
    assert "does not prove that hiring is open" in SEARCH_PROMPT
    assert "explicit application deadline/range end" in SEARCH_PROMPT
    assert "is before the reference date" in SEARCH_PROMPT
    assert "Never treat the start of a date range or the" in SEARCH_PROMPT
    assert "If status or date meaning is unclear" in SEARCH_PROMPT


def test_verification_reserve_only_blocks_when_a_detailed_candidate_is_possible():
    config = Settings(
        _env_file=None,
        search_max_tokens=200_000,
        search_max_model_calls=40,
    )
    no_candidate = SearchSession(
        config,
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        AsyncMock(),
        official_domains={"careers.example.com"},
    )
    no_candidate.budget.tokens = 86_096
    no_candidate.budget.calls = 14
    no_candidate._sync_verification_reserve()
    assert no_candidate.budget.verification_tokens == 0
    assert no_candidate.budget.verification_calls == 0
    assert no_candidate.budget.reserve(26_975, 3_072, 5_523) == 35_570

    pending = SearchSession(
        config,
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        AsyncMock(),
        official_domains={"careers.example.com"},
    )
    pending.add(
        Hit(url="https://jobs.careers.example.com/role/1", title="Python Engineer"), "Python"
    )
    pending._sync_verification_reserve()
    assert pending.budget.verification_tokens == 80_000
    assert pending.budget.verification_calls == 16
    pending.budget.tokens = 86_096
    pending.budget.calls = 14
    with pytest.raises(VerificationReserve, match="verification_reserve"):
        pending.budget.reserve(26_975, 3_072, 5_523)

    pending.run.candidates["job_1"].capture = Capture(
        status="source_failure", error_code="NETWORK_PERMISSION_DENIED"
    )
    pending._sync_verification_reserve()
    assert pending.budget.verification_tokens == 0
    assert pending.budget.verification_calls == 0


def test_untrusted_parent_does_not_activate_detail_verification_reserve():
    config = Settings(_env_file=None, search_max_tokens=200_000, search_max_model_calls=40)
    session = SearchSession(
        config,
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        AsyncMock(),
        official_domains={"trusted.example.com"},
    )
    parent_url = "https://employer.example/careers"
    parent = session.add(Hit(url=parent_url, title="Employer careers"), "AI")
    parent.capture = Capture(
        status="ok",
        posting=PostingInput(source_url=parent_url, company="Employer", title="Careers"),
    )
    parent.source_unconfirmed = True
    child = session.add(
        Hit(url="https://jobs.vendor.example/role/42", title="AI Engineer"),
        "AI",
        parent=parent.id,
    )

    session._sync_verification_reserve()
    assert not session._can_detail_verify(child)
    assert session.budget.verification_tokens == 0
    assert session.budget.verification_calls == 0
    session.budget.tokens = 86_096
    assert session.budget.reserve(26_975, 3_072, 5_523) == 35_570

    trusted = SearchSession(
        config,
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        AsyncMock(),
        official_domains={"trusted.example.com"},
    )
    trusted_parent = trusted.add(
        Hit(url="https://trusted.example.com/careers", title="Employer careers"), "AI"
    )
    trusted_parent.capture = Capture(
        status="ok",
        posting=PostingInput(
            source_url="https://trusted.example.com/careers",
            company="Employer",
            title="Careers",
        ),
    )
    trusted_parent.source_provenance = SourceProvenance(
        status="confirmed",
        reason="Trusted parent source",
        requested_url="https://trusted.example.com/careers",
        final_url="https://trusted.example.com/careers",
    )
    trusted_child = trusted.add(
        Hit(url="https://jobs.vendor.example/role/43", title="AI Engineer"),
        "AI",
        parent=trusted_parent.id,
    )
    trusted._sync_verification_reserve()
    assert trusted._can_detail_verify(trusted_child)
    assert trusted.budget.verification_tokens == 80_000
    assert trusted.budget.verification_calls == 16


def test_budget_stops_graph_and_preserves_partial_observations():
    calls = run_local({}, keywords=["AI"], search_max_model_calls=4)
    queries = run_local({}, keywords=["AI"], search_max_queries=1)
    pages = run_local({}, keywords=["AI"], search_max_pages=1)
    tokens = run_local({}, keywords=["AI"], search_max_tokens=1024)
    assert calls.status == "partial" and calls.stop_reason == "model_call_budget"
    assert calls.model_calls == 4 and calls.queries == 1 and calls.candidates
    assert (
        queries.status == "partial"
        and queries.queries == 1
        and queries.stop_reason == "query_budget"
    )
    assert pages.status == "partial" and pages.pages == 1 and pages.stop_reason == "page_budget"
    assert tokens.stop_reason == "token_budget" and tokens.model_calls == 0


def test_unseen_candidate_cannot_be_fetched_and_verifier_has_limit():
    provider = CorpusProvider()
    settings = Settings(_env_file=None, search_max_verifications=1)
    verifier = AsyncMock(return_value=("eligible", "verified", None))
    session = SearchSession(settings, SearchRequest(), provider, {}, [], [], verifier)

    async def run():
        assert (await session.fetch("not-observed"))["status"] == "unknown_or_already_fetched"
        assert session.run.pages == 0
        await session.search("의료 제조", "KEYWORD", "test", [])
        await session.fetch("job_1")
        await session.fetch("job_2")
        await session.verify("job_1")
        with pytest.raises(SearchLimit, match="verification_budget"):
            await session.verify("job_2")

    asyncio.run(run())
    verifier.assert_awaited_once()


def test_tavily_contract_is_mocked_without_provider_calls(monkeypatch):
    requested = AsyncMock(
        return_value={
            "results": [{"title": "AI", "url": "https://example.com/jobs/1", "content": "Role"}]
        }
    )
    monkeypatch.setattr("app.search_provider.request_json", requested)
    provider = TavilyProvider(
        Settings(_env_file=None, tavily_api_key="only-fake", route_agent_demo_token="local")
    )

    async def search():
        token = active_paid_access.set(PaidAccess("web", lambda _: None))
        try:
            return await provider.search("AI", 5)
        finally:
            active_paid_access.reset(token)

    hits = asyncio.run(search())
    assert len(hits) == 1 and hits[0].snippet == "Role"
    target, payload, _ = requested.await_args.args
    assert target == "https://api.tavily.com/search"
    assert payload["max_results"] == 5 and payload["include_raw_content"] is False
    assert payload["include_published_date"] is True
    assert "time_range" not in payload and "filter_by_published_date" not in payload


def test_tavily_provider_forwards_optional_source_domains_without_real_api_calls(monkeypatch):
    requested = AsyncMock(return_value={"results": []})
    monkeypatch.setattr("app.search_provider.request_json", requested)
    provider = TavilyProvider(
        Settings(_env_file=None, tavily_api_key="mock-only", route_agent_demo_token="local")
    )

    async def search():
        token = active_paid_access.set(PaidAccess("web", lambda _: None))
        try:
            return await provider.search(
                "AI platform",
                5,
                include_domains=["careers.new-employer.example"],
                exclude_domains=["repeated-board.example"],
            )
        finally:
            active_paid_access.reset(token)

    assert asyncio.run(search()) == []
    _, payload, _ = requested.await_args.args
    assert payload["include_domains"] == ["careers.new-employer.example"]
    assert payload["exclude_domains"] == ["repeated-board.example"]


def test_capture_request_uses_longer_timeout_and_preserves_gateway_error(monkeypatch):
    requested = AsyncMock(return_value={"status": "source_failure", "error_code": "TLS_ERROR"})
    monkeypatch.setattr("app.search_provider.request_json", requested)
    provider = TavilyProvider(
        Settings(_env_file=None, route_agent_demo_token="local-gateway-token")
    )
    capture = asyncio.run(
        provider.fetch(Hit(url="https://example.com/jobs/1", title="Python Engineer"))
    )
    assert capture.status == "source_failure" and capture.error_code == "TLS_ERROR"
    assert capture.error_scope == "source"
    assert requested.await_args.kwargs["timeout"] == 30


def test_gateway_network_failures_are_scoped_to_runtime_not_the_job_host(monkeypatch):
    async def denied(*_args, **_kwargs):
        raise SourceError("network_permission_denied")

    monkeypatch.setattr("app.search_provider.request_json", denied)
    provider = TavilyProvider(
        Settings(_env_file=None, route_agent_demo_token="local-gateway-token")
    )
    capture = asyncio.run(
        provider.fetch(Hit(url="https://new-employer.example/jobs/1", title="AI Engineer"))
    )
    assert capture.error_code == "gateway_network_permission_denied"
    assert capture.error_scope == "runtime"

    async def blocked_page(*_args, **_kwargs):
        return {"status": "source_failure", "error_code": "ACCESS_RESTRICTED"}

    monkeypatch.setattr("app.search_provider.request_json", blocked_page)
    capture = asyncio.run(
        provider.fetch(Hit(url="https://new-employer.example/jobs/1", title="AI Engineer"))
    )
    assert capture.error_code == "ACCESS_RESTRICTED" and capture.error_scope == "source"


def test_request_json_classifies_network_permission_errors(monkeypatch):
    from urllib.error import URLError

    class DeniedOpener:
        def open(self, _request, *, timeout):
            assert timeout == 30
            raise URLError(PermissionError(13, "network denied"))

    monkeypatch.setattr("app.search_provider.build_opener", lambda *_handlers: DeniedOpener())
    with pytest.raises(SourceError, match="network_permission_denied"):
        asyncio.run(request_json("http://127.0.0.1:3000/capture", {}, {}, timeout=30))


def test_dynamic_source_conditions_reach_provider_and_are_logged_separately_from_query_changes():
    calls = []

    class Provider:
        async def search(self, query, limit, *, include_domains=None, exclude_domains=None):
            calls.append((query, limit, include_domains, exclude_domains))
            if include_domains:
                source = include_domains[0]
            elif exclude_domains:
                source = "newly-discovered.example"
            else:
                source = "first-public-source.example"
            suffix = 1 if include_domains else len(calls)
            return [Hit(url=f"https://{source}/jobs/{suffix}", title="AI developer")]

        async def fetch(self, hit):
            raise AssertionError(f"Unexpected fetch: {hit.url}")

    session = SearchSession(
        Settings(_env_file=None, search_results_per_query=5),
        SearchRequest(),
        Provider(),
        {},
        [],
        [],
        AsyncMock(),
    )

    async def run():
        first = await session.search(
            "AI backend", "KEYWORD", "discover", [], source_intent="discover public sources"
        )
        focused = await session.search(
            "AI backend",
            "SOURCE",
            "focus on an observed promising host",
            [],
            source_intent="focus observed source",
            include_domains=["first-public-source.example"],
        )
        switched = await session.search(
            "AI backend",
            "SOURCE_SWITCH",
            "move away from repeated source",
            [],
            source_intent="switch to a different public source",
            exclude_domains=["first-public-source.example"],
        )
        return first, focused, switched

    first, focused, switched = asyncio.run(run())
    assert calls == [
        ("AI backend", 5, None, None),
        ("AI backend", 5, ["first-public-source.example"], None),
        ("AI backend", 5, None, ["first-public-source.example"]),
    ]
    assert first["query_changed"] is None and first["source_conditions_changed"] is None
    assert focused["query_changed"] is False and focused["source_conditions_changed"] is True
    assert focused["duplicates"] == 1
    assert focused["duplicate_hosts"] == ["first-public-source.example"]
    assert switched["query_changed"] is False and switched["source_conditions_changed"] is True
    assert focused["source_intent_changed"] is True and switched["source_intent_changed"] is True
    assert first["source_hosts"] == ["first-public-source.example"]
    assert focused["source_hosts"] == ["first-public-source.example"]
    assert switched["source_hosts"] == ["newly-discovered.example"]


def test_source_domain_conditions_are_dynamic_and_checked_for_conflicts():
    assert normalize_source_domains(["CAREERS.NEW-EMPLOYER.example"], ["old-board.example"]) == (
        ["careers.new-employer.example"],
        ["old-board.example"],
    )
    assert normalize_source_domains(None, None) == ([], [])
    with pytest.raises(ValueError, match="overlapping_source_domains"):
        normalize_source_domains(["jobs.example.com"], ["example.com"])
    with pytest.raises(ValueError, match="invalid_included_domain"):
        normalize_source_domains(["https://private.example/jobs"], None)
    with pytest.raises(ValueError, match="invalid_included_domain"):
        normalize_source_domains(["*.private.example"], None)


def test_search_history_separates_source_failures_from_runtime_and_legacy_unknowns():
    class EmptyProvider:
        async def search(self, _query, _limit, **_conditions):
            return []

        async def fetch(self, hit):
            raise AssertionError(f"Unexpected fetch: {hit.url}")

    session = SearchSession(
        Settings(_env_file=None), SearchRequest(), EmptyProvider(), {}, [], [], AsyncMock()
    )
    asyncio.run(
        session.search(
            "AI platform",
            "KEYWORD",
            "discover",
            [],
            source_intent="discover public sources",
        )
    )
    source_candidate = session.add(Hit(url="https://blocked.example/job", title="Role"), "AI")
    runtime_candidate = session.add(Hit(url="https://jobs.example/role", title="Role"), "AI")
    legacy_candidate = session.add(Hit(url="https://old.example/role", title="Role"), "AI")
    session.record(
        "fetch_job_page",
        candidate_id=source_candidate.id,
        status="source_failure",
        error="ACCESS_RESTRICTED",
        failure_scope="source",
    )
    session.record(
        "fetch_job_page",
        candidate_id=runtime_candidate.id,
        status="source_failure",
        error="NETWORK_PERMISSION_DENIED",
        failure_scope="runtime",
    )
    session.record(
        "fetch_job_page",
        candidate_id=legacy_candidate.id,
        status="source_failure",
        error="FETCH_FAILED",
    )

    history = SearchSession._history_summary(session.run)
    assert history["searches"][0]["source_intent"] == "discover public sources"
    assert history["source_hosts"] == []
    assert history["source_failures"] == [{"host": "blocked.example", "error": "ACCESS_RESTRICTED"}]
    assert history["runtime_failures"] == [{"error": "NETWORK_PERMISSION_DENIED"}]
    assert history["unclassified_failures"] == [{"host": "old.example", "error": "FETCH_FAILED"}]


def test_mock_planner_can_use_prior_source_history_to_select_next_search_conditions():
    previous = SearchRun(
        mode="live",
        steps=[
            {
                "tool": "search_web",
                "query": "AI platform engineer",
                "strategy": "KEYWORD",
                "source_intent": "discover public job sources",
                "source_hosts": ["promising-employer.example"],
                "duplicate_hosts": ["repeated-board.example"],
                "include_domains": [],
                "exclude_domains": [],
                "duplicates": 2,
            }
        ],
    )
    calls = []

    class Provider:
        async def search(self, query, limit, *, include_domains=None, exclude_domains=None):
            calls.append((query, include_domains, exclude_domains))
            source = include_domains[0] if include_domains else "new-source.example"
            return [Hit(url=f"https://{source}/careers/role", title="AI Engineer")]

        async def fetch(self, hit):
            raise AssertionError(f"Unexpected fetch: {hit.url}")

    class HistorySelectingModel(ChatOpenAI):
        bind_tools = ChatOpenAI.bind_tools

        async def _agenerate(self, messages, **kwargs):
            results = {}
            for message in messages:
                if isinstance(message, ToolMessage) and message.name:
                    results.setdefault(message.name, []).append(json.loads(message.text))
            for name in ("read_user_profile", "read_known_jobs", "read_search_history"):
                if name not in results:
                    next_name, arguments = name, {}
                    break
            else:
                if "search_web" not in results:
                    history = results["read_search_history"][0]["runs"][0]
                    next_name = "search_web"
                    arguments = {
                        "query": history["queries"][-1],
                        "strategy": "SOURCE",
                        "reason": "Move away from the source that repeated vacancies.",
                        "source_intent": "switch away from the repeated observed source",
                        "exclude_domains": history["searches"][-1]["duplicate_hosts"],
                    }
                else:
                    next_name, arguments = "SearchStop", {"reason": "source search complete"}
            return ChatResult(
                generations=[
                    ChatGeneration(
                        message=AIMessage(
                            content="",
                            tool_calls=[
                                {
                                    "name": next_name,
                                    "args": arguments,
                                    "id": f"mock-{len(messages)}",
                                }
                            ],
                            usage_metadata={
                                "input_tokens": 0,
                                "output_tokens": 0,
                                "total_tokens": 0,
                            },
                        )
                    )
                ]
            )

    model = HistorySelectingModel(
        model="route-history-mock", api_key="mock-only", use_responses_api=False
    )
    session = SearchSession(
        Settings(_env_file=None, search_max_model_calls=10, search_max_tokens=20000),
        SearchRequest(live=True),
        Provider(),
        {},
        [],
        [previous],
        AsyncMock(),
    )
    run = asyncio.run(session.adaptive(model))
    assert run.queries == 1
    assert calls == [("AI platform engineer", None, ["repeated-board.example"])]
    step = next(item for item in run.steps if item["tool"] == "search_web")
    assert step["source_conditions_changed"] is None
    assert step["exclude_domains"] == ["repeated-board.example"]
    assert step["source_hosts"] == ["new-source.example"]


def test_fixed_comparison_keeps_modes_and_expenses_explicit():
    gold = json.loads(GOLD.read_text(encoding="utf-8"))
    rows = asyncio.run(
        compare(Settings(_env_file=None), {"bachelor": gold["bachelor"]}, False, None)
    )
    assert [item["policy"] for item in rows] == ["keyword", "static", "rules", "adaptive"]
    assert all(
        item["provider"] == "synthetic_corpus" and item["metrics"]["tokens"] is None
        for item in rows
    )
    assert all(item["metrics"]["estimated_cost"] is None for item in rows)
    assert all(item["metrics"]["stop_reason"] != "search_execution_error" for item in rows)
    keyword = rows[0]
    assert all(checkpoint["searches_executed"] == 1 for checkpoint in keyword["search_checkpoints"])
    rules = next(item for item in rows if item["policy"] == "rules")
    assert rules["metrics"]["direct_candidate_recall"] == 2 / 3
    assert rules["metrics"]["candidate_recall"] == 1
    assert rules["metrics"]["verified_recall"] == 2 / 3
    assert rules["metrics"]["not_found_gold"] == []
    assert rules["metrics"]["found_unverified_gold"] == ["https://jobs.example.test/phase2_06"]
    assert rules["search_checkpoints"][0]["verified_recall"] == 0
    assert rules["search_checkpoints"][-1]["verified_recall"] == 2 / 3


def test_parallel_requests_do_not_fetch_or_verify_the_same_candidate_twice(monkeypatch):
    provider = CorpusProvider()
    original = provider.fetch

    async def delayed_fetch(item):
        await asyncio.sleep(0)
        return await original(item)

    async def delayed_verify(_item):
        await asyncio.sleep(0)
        return "eligible", "fixture confirmed", None

    fetch_mock = AsyncMock(side_effect=delayed_fetch)
    monkeypatch.setattr(provider, "fetch", fetch_mock)
    verifier = AsyncMock(side_effect=delayed_verify)
    session = SearchSession(
        Settings(_env_file=None), SearchRequest(), provider, {}, [], [], verifier
    )

    async def run():
        await session.search("의료", "KEYWORD", "concurrency check", [])
        _, fetch_duplicate = await asyncio.gather(session.fetch("job_1"), session.fetch("job_1"))
        _, verify_duplicate = await asyncio.gather(session.verify("job_1"), session.verify("job_1"))
        assert fetch_duplicate["status"] == "fetch_in_progress"
        assert verify_duplicate["status"] == "verification_in_progress"

    asyncio.run(run())
    fetch_mock.assert_awaited_once()
    verifier.assert_awaited_once()
    assert session.run.pages == session.run.verifications == 1


def test_unconfirmed_publisher_gets_provisional_analysis_but_never_official_verification(
    monkeypatch,
):
    provider = CorpusProvider()
    urls = ["https://unconfirmed.example.test/role", "https://careers.publisher.example.test/role"]

    async def fetch(item):
        return Capture(
            status="ok",
            requested_url=item.url,
            posting=PostingInput(source_url=item.url, documents=[{"text": "필수: 학사 이상"}]),
        )

    monkeypatch.setattr(provider, "fetch", fetch)
    verifier = AsyncMock(return_value=("eligible", "confirmed", None))
    session = SearchSession(
        Settings(_env_file=None, search_max_verifications=2),
        SearchRequest(live=True),
        provider,
        {},
        [],
        [],
        verifier,
        official_domains={"publisher.example.test"},
    )

    async def run():
        first, second = [session.add(Hit(url=url, title="공고"), "학사") for url in urls]
        await session.fetch(first.id)
        await session.fetch(second.id)
        unconfirmed = await session.verify(first.id)
        assert unconfirmed["outcome"] == "unverified"
        assert unconfirmed["detailed"] is False and unconfirmed["provisional"] is True
        assert session.run.verifications == 0
        assert session.run.provisional_analyses == 1
        assert session.run.candidates[first.id].provisional_analysis is True
        repeated = await session.verify(first.id)
        assert repeated["status"] == "already_analyzed"
        result = await session.verify(second.id)
        assert result["outcome"] == "eligible" and result["detailed"] is True

    asyncio.run(run())
    assert verifier.await_count == 2
    assert session.run.verifications == 1
    assert session.run.view()["unconfirmed_sources"][0]["final_url"] == urls[0]


def test_allowlisted_final_url_with_invalid_redirect_chain_is_held_before_verification():
    requested_url = "https://redirect.example.test/job/REQ-42"
    official_url = "https://publisher.example.test/job/REQ-42"
    verifier = AsyncMock(return_value=("eligible", "JD 검증 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        verifier,
        official_domains={"publisher.example.test"},
    )
    candidate = session.add(Hit(url=requested_url, title="AI Engineer"), "AI platform")
    candidate.capture = Capture(
        status="ok",
        requested_url=requested_url,
        redirects=[
            SourceRedirect(
                from_url="https://different.example.test/job/REQ-42",
                status=302,
                to_url=official_url,
            )
        ],
        posting=PostingInput(
            source_url=official_url,
            company="Employer",
            title="AI Engineer",
            documents=[{"text": "공식 채용공고 원문"}],
        ),
    )

    candidate.source_provenance = session._assess_source(candidate)
    candidate.source_unconfirmed = candidate.source_provenance.status != "confirmed"
    result = asyncio.run(session.verify(candidate.id))

    assert result["outcome"] == "unverified" and result["provisional"] is True
    assert candidate.source_provenance.status == "unverified"
    assert "redirect_chain_invalid" in candidate.source_provenance.basis
    verifier.assert_awaited_once_with(candidate)


def test_allowlisted_redirect_to_a_different_posting_id_is_held_before_verification():
    requested_url = "https://redirect.example.test/job/REQ-42"
    official_url = "https://publisher.example.test/job/REQ-43"
    verifier = AsyncMock(return_value=("eligible", "JD 검증 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        verifier,
        official_domains={"publisher.example.test"},
    )
    candidate = session.add(Hit(url=requested_url, title="AI Engineer"), "AI platform")
    candidate.capture = Capture(
        status="ok",
        requested_url=requested_url,
        redirects=[SourceRedirect(from_url=requested_url, status=302, to_url=official_url)],
        posting=PostingInput(
            source_url=official_url,
            company="Employer",
            title="AI Engineer",
            documents=[{"text": "다른 채용공고 원문"}],
        ),
    )

    candidate.source_provenance = session._assess_source(candidate)
    candidate.source_unconfirmed = candidate.source_provenance.status != "confirmed"
    result = asyncio.run(session.verify(candidate.id))

    assert result["outcome"] == "unverified" and result["provisional"] is True
    assert candidate.source_provenance.posting_identifier_match is False
    verifier.assert_awaited_once_with(candidate)


def test_search_can_explore_new_publisher_without_changing_official_domains(monkeypatch):
    provider = CorpusProvider()
    url = "https://careers.new-publisher.example/role"
    search = AsyncMock(return_value=[Hit(url=url, title="신입 플랫폼 개발")])
    fetch = AsyncMock(
        return_value=Capture(
            status="ok",
            posting=PostingInput(source_url=url, documents=[{"text": "학사 지원 가능"}]),
        )
    )
    monkeypatch.setattr(provider, "search", search)
    monkeypatch.setattr(provider, "fetch", fetch)
    verifier = AsyncMock(return_value=("eligible", "원문 조건 분석 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        provider,
        {},
        [],
        [],
        verifier,
        official_domains={"publisher.example.test"},
    )

    async def run():
        step = await session.search(
            "신입 플랫폼 site:careers.new-publisher.example", "SOURCE_SWITCH", "출처 재탐색", []
        )
        [candidate_id] = step["result_ids"]
        await session.fetch(candidate_id)
        return await session.verify(candidate_id)

    result = asyncio.run(run())
    search.assert_awaited_once()
    fetch.assert_awaited_once()
    verifier.assert_awaited_once_with(session.run.candidates[result["candidate_id"]])
    assert result["outcome"] == "unverified" and result["provisional"] is True
    assert session.run.candidates[result["candidate_id"]].provisional_analysis is True
    assert session.run.view()["unconfirmed_sources"][0]["url"] == url


def test_trusted_publisher_link_confirms_external_hosted_job_without_trusting_provider_domain():
    home = "https://known.example.test/"
    careers = "https://known.example.test/careers"
    vendor_link = "https://jobs.vendor.example/posting/REQ-42"
    final_job = "https://apply.vendor.example/jobs/REQ-42"
    other_job = "https://apply.vendor.example/jobs/REQ-99"
    pages = {
        home: Capture(
            status="listing",
            requested_url=home,
            posting=PostingInput(source_url=home, company="First Employer", title="Careers"),
            publisher_identity=PublisherIdentity(
                name="First Employer", url=home, source="json-ld-organization"
            ),
            links=[Hit(url=careers, title="채용 페이지", linked_from_url=home)],
        ),
        careers: Capture(
            status="listing",
            requested_url=careers,
            posting=PostingInput(source_url=careers, company="First Employer", title="Careers"),
            links=[Hit(url=vendor_link, title="AI Platform Engineer", linked_from_url=careers)],
        ),
        vendor_link: Capture(
            status="ok",
            requested_url=vendor_link,
            redirects=[SourceRedirect(from_url=vendor_link, status=302, to_url=final_job)],
            posting=PostingInput(
                source_url=final_job,
                company="First Employer",
                title="AI Platform Engineer",
                documents=[{"text": "지원 자격 및 담당 업무 원문"}],
            ),
        ),
        other_job: Capture(
            status="ok",
            requested_url=other_job,
            posting=PostingInput(
                source_url=other_job,
                company="Other Employer",
                title="Data Analyst",
                documents=[{"text": "다른 공고 원문"}],
            ),
        ),
    }

    class Provider:
        async def search(self, _query, _limit, **_conditions):
            return []

        async def fetch(self, hit):
            return pages[hit.url]

    verifier = AsyncMock(return_value=("eligible", "JD 검증 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        Provider(),
        {},
        [],
        [],
        verifier,
        official_domains={"known.example.test"},
    )

    async def run():
        linked_job = session.add(Hit(url=vendor_link, title="AI Platform Engineer"), "AI platform")
        await session.fetch(linked_job.id)
        root = session.add(Hit(url=home, title="First Employer"), "AI platform")
        root_links = await session.fetch(root.id)
        career_id = root_links["result_ids"][0]
        career_links = await session.fetch(career_id)
        job_id = career_links["result_ids"][0]
        assert job_id == linked_job.id
        return await session.verify(job_id)

    result = asyncio.run(run())
    candidate = next(item for item in session.run.candidates.values() if item.url == vendor_link)
    assert result["outcome"] == "eligible"
    assert candidate.source_provenance.status == "confirmed"
    assert candidate.source_provenance.company_match and candidate.source_provenance.role_match
    assert candidate.source_provenance.posting_identifier == "REQ-42"
    assert candidate.source_provenance.posting_identifier_match is True
    assert len(candidate.source_provenance.links) == 2
    assert str(candidate.source_provenance.links[-1].redirects[0].to_url) == final_job
    assert str(candidate.source_provenance.redirects[0].to_url) == final_job
    assert candidate.source_provenance.publisher_redirects == []
    assert "trusted_publisher_source" in candidate.source_provenance.basis
    assert session.official_domains == {"known.example.test"}
    verifier.assert_awaited_once_with(candidate)

    unrelated = session.add(Hit(url=other_job, title="Data Analyst"), "AI platform")

    async def verify_unrelated():
        await session.fetch(unrelated.id)
        return await session.verify(unrelated.id)

    unrelated_result = asyncio.run(verify_unrelated())
    assert unrelated_result["outcome"] == "unverified" and unrelated_result["provisional"] is True
    assert session.run.candidates[unrelated.id].source_provenance.status == "unverified"
    assert session.run.candidates[unrelated.id].outcome == "unverified"
    assert session.official_domains == {"known.example.test"}

    changed_posting = candidate.capture.posting.model_copy(
        update={"source_url": final_job.replace("REQ-42", "REQ-43")}
    )
    changed_capture = candidate.capture.model_copy(update={"posting": changed_posting})
    mismatched = candidate.model_copy(update={"capture": changed_capture})
    mismatch = session._assess_source(mismatched)
    assert mismatch.status == "unverified"
    assert mismatch.posting_identifier_match is False

    broken_capture = candidate.capture.model_copy(
        update={
            "redirects": [
                SourceRedirect(
                    from_url="https://unexpected.vendor.example/REQ-42",
                    status=302,
                    to_url=final_job,
                )
            ]
        }
    )
    broken = candidate.model_copy(update={"capture": broken_capture})
    assert session._assess_source(broken).status == "unverified"


@pytest.mark.parametrize(
    ("link_mode", "expected_reason"),
    [
        (
            "none",
            "기업 페이지에서 해당 기업의 JD까지 이어지는 독립적으로 신뢰된 링크 근거가 없습니다.",
        ),
        (
            "mismatch",
            "기업명, 직무명 또는 공고 식별자 일치 근거가 부족합니다.",
        ),
        (
            "company_mismatch",
            "기업명, 직무명 또는 공고 식별자 일치 근거가 부족합니다.",
        ),
        (
            "match",
            "기업 페이지의 조직명과 연결 직무는 공고와 일치하지만, 독립적으로 신뢰된 발행 출처가 없습니다.",
        ),
    ],
)
def test_unknown_publisher_self_claim_never_confirms_even_with_matching_job_link(
    link_mode, expected_reason
):
    home = "https://unlisted-employer.example/"
    posting_url = "https://jobs.vendor.example/posting/REQ-77"
    pages = {
        home: Capture(
            status="listing",
            requested_url=home,
            posting=PostingInput(source_url=home, company="Unlisted Employer", title="Careers"),
            publisher_identity=PublisherIdentity(
                name="Unlisted Employer", url=home, source="json-ld-organization"
            ),
            links=[
                Hit(
                    url=posting_url,
                    title="채용 보기" if link_mode == "mismatch" else "AI Platform Engineer",
                    linked_from_url=home,
                )
            ]
            if link_mode != "none"
            else [],
        ),
        posting_url: Capture(
            status="ok",
            requested_url=posting_url,
            posting=PostingInput(
                source_url=posting_url,
                company="Different Employer"
                if link_mode == "company_mismatch"
                else "Unlisted Employer",
                title="AI Platform Engineer",
                documents=[{"text": "지원 자격 및 담당 업무 원문"}],
            ),
        ),
    }

    class Provider:
        async def search(self, _query, _limit, **_conditions):
            return []

        async def fetch(self, hit):
            return pages[hit.url]

    verifier = AsyncMock(return_value=("eligible", "원문 잠정 분석 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        Provider(),
        {},
        [],
        [],
        verifier,
        official_domains={"known.example.test"},
    )

    async def run():
        root = session.add(Hit(url=home, title="Unlisted Employer"), "AI platform")
        links = await session.fetch(root.id)
        if link_mode == "none":
            candidate = session.add(
                Hit(url=posting_url, title="AI Platform Engineer"), "AI platform"
            )
            candidate_id = candidate.id
        else:
            candidate_id = links["result_ids"][0]
        await session.fetch(candidate_id)
        return await session.verify(candidate_id)

    result = asyncio.run(run())
    candidate = next(item for item in session.run.candidates.values() if item.url == posting_url)
    assert result["outcome"] == "unverified" and result["provisional"] is True
    assert candidate.reason.startswith(expected_reason)
    if link_mode == "match":
        assert candidate.source_provenance.company_match is True
        assert candidate.source_provenance.role_match is True
        assert candidate.source_provenance.links
        assert "trusted_publisher_not_established" in candidate.source_provenance.basis
    assert verifier.await_count == 1


def test_confirmed_posting_does_not_become_trust_root_for_another_posting():
    parent_url = "https://jobs.vendor.example/posting/REQ-42"
    child_url = "https://jobs.vendor.example/posting/REQ-43"
    verifier = AsyncMock(return_value=("eligible", "JD 검증 완료", None))
    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        verifier,
        official_domains={"known.example.test"},
    )
    parent = session.add(Hit(url=parent_url, title="AI Engineer"), "AI platform")
    parent.capture = Capture(
        status="ok",
        requested_url=parent_url,
        posting=PostingInput(
            source_url=parent_url,
            company="Employer",
            title="AI Engineer",
            documents=[{"text": "확인된 기존 공고 원문"}],
        ),
        publisher_identity=PublisherIdentity(
            name="Employer", url=parent_url, source="json-ld-organization"
        ),
        links=[Hit(url=child_url, title="Data Analyst", linked_from_url=parent_url)],
    )
    parent.source_provenance = SourceProvenance(
        status="confirmed",
        reason="이전에 확인된 특정 공고",
        requested_url=parent_url,
        final_url=parent_url,
        company_match=True,
        role_match=True,
    )
    child = session.add(Hit(url=child_url, title="Data Analyst"), "AI platform")
    child.capture = Capture(
        status="ok",
        requested_url=child_url,
        posting=PostingInput(
            source_url=child_url,
            company="Employer",
            title="Data Analyst",
            documents=[{"text": "별도 신규 공고 원문"}],
        ),
    )

    assert session._record_observed_link(
        child, parent.id, Hit(url=child_url, title="Data Analyst", linked_from_url=parent_url)
    )
    result = asyncio.run(session.verify(child.id))

    assert result["outcome"] == "unverified" and result["provisional"] is True
    assert child.source_provenance.status == "unverified"
    assert "trusted_publisher_not_established" in child.source_provenance.basis
    verifier.assert_awaited_once_with(child)


def test_last_model_response_crossing_token_budget_is_reported_as_partial():
    session = SearchSession(
        Settings(_env_file=None, search_max_tokens=1024),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        AsyncMock(),
    )

    async def operation():
        reservation = session.budget.reserve(600, 250, 50)
        await session.search("의료", "KEYWORD", "preserve existing result", [])
        session.budget.settle(reservation, (1000, 200))
        return "terminal response"

    run = asyncio.run(session.execute(operation))
    assert run.status == "partial" and run.stop_reason == "token_budget"
    assert run.model_calls == 1 and run.tokens == 1200 and run.candidates


def test_budget_releases_measured_reservations_but_holds_missing_usage_and_logs_block():
    budget = ModelBudget(max_calls=20, max_tokens=60000)
    events = []
    token = active_paid_access.set(PaidAccess("corpus", events.append))
    try:
        first = budget.reserve(11000, 3072, 2328)
        budget.settle(first, (11081, 935))
        assert budget.tokens == 12016 and budget.measured

        second = budget.reserve(10000, 3072, 2128)
        budget.settle(second, None)
        assert budget.tokens == 12016 + second and not budget.measured
        with pytest.raises(SearchLimit, match="token_budget"):
            budget.reserve(25000, 3072, 5128)
        assert budget.calls == 2 and budget.tokens == 27216
    finally:
        active_paid_access.reset(token)

    assert events == budget.events
    assert events[1]["released_reservation_tokens"] == first
    assert events[3]["released_reservation_tokens"] == 0
    assert events[-1] == {
        "event": "model_budget_reservation",
        "next_call": 3,
        "cumulative_actual_tokens": 12016,
        "estimated_input_tokens": 25000,
        "reserved_output_tokens": 3072,
        "safety_margin_tokens": 5128,
        "total_reserved_tokens": 33200,
        "remaining_tokens_before_reservation": 32784,
        "block_reason": "token_budget",
    }


def test_call_budget_and_output_limit_reach_chat_completions_transport():
    calls = []

    def answer_model(request):
        calls.append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-offline-review",
                "object": "chat.completion",
                "created": 0,
                "model": "test-model",
                "usage": {"prompt_tokens": 70, "completion_tokens": 10, "total_tokens": 80},
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "tool_calls",
                        "message": {
                            "role": "assistant",
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "call_review",
                                    "type": "function",
                                    "function": {
                                        "name": "search_web",
                                        "arguments": json.dumps(
                                            {
                                                "query": "healthcare",
                                                "strategy": "KEYWORD",
                                                "reason": "transport test",
                                                "source_intent": "discover public sources",
                                            }
                                        ),
                                    },
                                }
                            ],
                        },
                    }
                ],
            },
        )

    async def run_search():
        session = SearchSession(
            Settings(_env_file=None, search_max_model_calls=1),
            SearchRequest(live=True),
            CorpusProvider(),
            {},
            [],
            [],
            AsyncMock(),
        )
        async with httpx.AsyncClient(transport=httpx.MockTransport(answer_model)) as client:
            model = ChatOpenAI(
                model="test-model",
                api_key="mock-only",
                base_url="https://model.invalid/v1",
                http_async_client=client,
                use_responses_api=False,
                max_retries=0,
            )
            return await session.adaptive(model)

    result = asyncio.run(run_search())
    assert len(calls) == 1 and calls[0]["max_completion_tokens"] == 1100
    assert result.status == "partial" and result.stop_reason == "model_call_budget"
    assert result.queries == result.model_calls == 1 and result.tokens == 80


def test_benchmark_trace_ids_require_model_activity(monkeypatch):
    from app import search_benchmark

    async def simulated_policy(policy, *_args):
        return SearchRun(mode="live", model_calls=int(policy in {"static", "adaptive"}))

    monkeypatch.setattr(search_benchmark, "run_policy", simulated_policy)
    sample = json.loads(GOLD.read_text(encoding="utf-8"))["bachelor"]
    rows = asyncio.run(
        compare(Settings(_env_file=None, langsmith_tracing=True), {"bachelor": sample}, True, None)
    )
    assert {row["policy"] for row in rows if row["trace_id"]} == {"static", "adaptive"}


def test_changed_search_observation_changes_followup_query_and_link_selection():
    async def explore(injected):
        provider = CorpusProvider()
        first = provider.rows[0]
        first["snippet"] = first["snippet"].replace("ML Platform", injected)
        sample = {"education": "학사"}

        async def verifier(item):
            return await verify_in_corpus(item, sample)

        session = SearchSession(
            Settings(_env_file=None),
            SearchRequest(keywords=["AI", "개발"]),
            provider,
            sample,
            ["https://jobs.example.test/phase2_01"],
            [],
            verifier,
        )
        return await session.adaptive(offline_model())

    original = asyncio.run(explore("ML Platform"))
    changed = asyncio.run(explore("unindexed-review-alias"))
    for result, expected in [(original, "ML Platform"), (changed, "unindexed-review-alias")]:
        queries = [step for step in result.steps if step["tool"] == "search_web"]
        assert queries[0]["query"] == "AI 개발"
        assert queries[1]["query"] == expected
        assert queries[1]["references"] == queries[0]["result_ids"]
    assert any(
        item.parent and item.url.endswith("phase2_08") for item in original.candidates.values()
    )
    assert all(not item.url.endswith("phase2_08") for item in changed.candidates.values())


def test_failed_candidate_is_recorded_once_and_does_not_block_next_candidate(tmp_path):
    calls = []
    failed_id = uuid4()

    async def verifier(item):
        calls.append(item.id)
        if item.id == "job_1":
            item.assessment_status = "failed"
            return "unverified", "MODEL_OUTPUT_TRUNCATED", failed_id
        item.assessment_status = "succeeded"
        return "eligible", "verified fixture", uuid4()

    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        verifier,
    )
    for suffix in ("first", "second"):
        url = f"https://careers.example.test/{suffix}"
        item = session.add(Hit(url=url, title=f"Role {suffix}"), "fixture")
        assert item
        item.capture = Capture(
            status="ok",
            requested_url=url,
            posting=PostingInput(source_url=url, documents=[{"text": "job description"}]),
        )

    failed = asyncio.run(session.verify("job_1"))
    repeated = asyncio.run(session.verify("job_1"))
    next_candidate = asyncio.run(session.verify("job_2"))

    first, second = session.run.candidates.values()
    assert calls == ["job_1", "job_2"]
    assert failed["outcome"] == "unverified"
    assert repeated["status"] == "candidate_not_ready"
    assert first.assessment_status == "failed" and first.assessment_id == failed_id
    assert first.reason == "MODEL_OUTPUT_TRUNCATED"
    assert next_candidate["outcome"] == "eligible"
    assert second.assessment_status == "succeeded"
    assert session.run.verifications == 2

    ledger = SearchLedger(RunHistory(tmp_path / "search.sqlite3"))
    ledger.save(session.run)
    saved = ledger.find(session.run.id)
    assert saved
    saved_failed = saved.candidates["job_1"]
    assert saved_failed.assessment_status == "failed"
    assert saved_failed.assessment_id == failed_id
    assert saved_failed.reason == "MODEL_OUTPUT_TRUNCATED"


@pytest.mark.parametrize("global_failure", ["model_call_budget", "openai_http_401"])
def test_global_paid_failure_blocks_next_candidate_and_preserves_prior_result(global_failure):
    calls = []

    async def verifier(item):
        require_paid_access()
        calls.append(item.id)
        return "eligible", "verified fixture", uuid4()

    session = SearchSession(
        Settings(_env_file=None),
        SearchRequest(live=True),
        CorpusProvider(),
        {},
        [],
        [],
        verifier,
    )
    for suffix in ("first", "second"):
        url = f"https://careers.example.test/{suffix}"
        item = session.add(Hit(url=url, title=f"Role {suffix}"), "fixture")
        assert item
        item.capture = Capture(
            status="ok",
            requested_url=url,
            posting=PostingInput(source_url=url, documents=[{"text": "job description"}]),
        )

    access = PaidAccess("web", lambda _event: None)
    token = active_paid_access.set(access)
    try:
        async def operation():
            await session.verify("job_1")
            access.fail(global_failure)
            await session.verify("job_2")

        run = asyncio.run(session.execute(operation))
    finally:
        active_paid_access.reset(token)

    assert calls == ["job_1"]
    assert run.status == "partial" and run.stop_reason == global_failure
    assert run.candidates["job_1"].outcome == "eligible"
    assert run.candidates["job_2"].assessment_id is None
