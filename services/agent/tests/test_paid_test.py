import asyncio
import json
from datetime import UTC, datetime
from unittest.mock import AsyncMock
from uuid import UUID

import httpx
import pytest

from app import paid_test
from app.agents.model import make_chat_model, model_tracing
from app.config import PAID_SEARCH_LIMITS, Settings
from app.paid_access import (
    PaidAccess,
    PaidAccessError,
    active_paid_access,
    after_openai_async,
    before_openai,
    before_openai_async,
    mark_paid_failure,
)
from app.repositories.history import RunHistory
from app.search import SearchLedger, SearchRun, SearchSession
from app.search_provider import SourceError, TavilyProvider


def settings(**extra):
    return Settings(
        _env_file=None, openai_api_key="mock-openai", tavily_api_key="mock-tavily", **extra
    )


def test_continue_after_truncation_does_not_latch_paid_failure_but_auth_does():
    access = PaidAccess("web", lambda _event: None, continue_after_truncation=True)
    token = active_paid_access.set(access)
    try:
        mark_paid_failure("model_output_truncated")
        assert access.failed is None
        mark_paid_failure("openai_http_401")
        assert access.failed == "openai_http_401"
        with pytest.raises(PaidAccessError, match="openai_http_401"):
            access.begin("openai")
    finally:
        active_paid_access.reset(token)


def mock_openai(monkeypatch, respond):
    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(
        "app.agents.model.openai_http_clients",
        lambda: (
            httpx.Client(transport=transport),
            httpx.AsyncClient(
                transport=transport,
                event_hooks={"request": [before_openai_async], "response": [after_openai_async]},
            ),
        ),
    )


def test_plan_and_missing_or_wrong_stage_approval_do_not_start_any_request(
    tmp_path, monkeypatch, capsys
):
    monkeypatch.setattr(paid_test, "STATE_PATH", tmp_path / "ledger")
    probe = AsyncMock(side_effect=AssertionError("No paid operation expected"))
    monkeypatch.setattr(paid_test, "tool_stage", probe)
    assert paid_test.main(["plan"]) == 0
    assert '"search_max_queries": 6' in capsys.readouterr().out
    for command in (
        ["tool"],
        ["tool", "--approve-stage", "web"],
        ["web", "--approve-stage", "web"],
    ):
        with pytest.raises(SystemExit):
            paid_test.main(command)
    assert not paid_test.STATE_PATH.exists()
    probe.assert_not_awaited()


def test_factory_blocks_network_without_approved_stage(monkeypatch):
    attempted = []

    def respond(request):
        attempted.append(request)
        raise AssertionError("Request reached transport before approval")

    mock_openai(monkeypatch, respond)
    with pytest.raises(PaidAccessError, match="paid_stage_approval_required"):
        asyncio.run(make_chat_model(settings()).ainvoke("should never be sent"))
    assert not attempted


def test_expanded_web_requires_separate_approval_and_compares_to_preserved_baseline(
    tmp_path, monkeypatch
):
    for previous in ("tool", "corpus", "web"):
        directory = tmp_path / previous
        directory.mkdir()
        (directory / "report.json").write_text(
            json.dumps(
                {
                    "status": "partial",
                    "usage": {"input_tokens": 21874, "output_tokens": 1375},
                    "estimated_cost": {"estimated_total": 0.01835337},
                    "result": {"stop_reason": "token_budget", "verifications": 0, "candidates": []},
                }
            )
        )
    baseline = (tmp_path / "web" / "report.json").read_bytes()

    async def simulated_web(_settings, _directory, _sample, *, expanded, run_id=None):
        assert expanded
        access = active_paid_access.get()
        access.begin("openai")
        access.openai_usage.append(
            {
                "input_tokens": 12000,
                "output_tokens": 1300,
                "reasoning_tokens": 50,
                "cached_input_tokens": 20,
                "cache_write_tokens": 0,
            }
        )
        access.begin("tavily")
        access.tavily_credits.append(1)
        return SearchRun(id=run_id or UUID(int=1), mode="live", status="completed", queries=1)

    monkeypatch.setattr(paid_test, "web_stage", simulated_web)
    with pytest.raises(PaidAccessError, match="matching --approve-stage"):
        asyncio.run(paid_test.execute_stage("web-expanded", "web", tmp_path, settings()))
    assert not (tmp_path / "web-expanded").exists()
    report = asyncio.run(
        paid_test.execute_stage("web-expanded", "web-expanded", tmp_path, settings())
    )
    assert report["status"] == "completed"
    comparison = report["web_comparison"]
    assert comparison["baseline"]["total_tokens"] == 23249
    assert comparison["expanded"]["total_tokens"] == 13300
    assert comparison["expanded"]["limits"] == {
        "search_max_queries": 25,
        "search_max_pages": 50,
        "search_max_verifications": 5,
        "search_max_model_calls": 80,
        "search_max_tokens": 400000,
        "search_timeout_seconds": 600,
    }
    assert (tmp_path / "web" / "report.json").read_bytes() == baseline
    with pytest.raises(PaidAccessError, match="attempt receipt"):
        paid_test.check_stage(tmp_path, "web-expanded", "web-expanded")


def test_expanded_transport_caps():
    access = PaidAccess("web-expanded", lambda _: None, model_calls=79, search_calls=24)
    assert access.begin("openai") == 80
    assert access.begin("tavily") == 25
    with pytest.raises(PaidAccessError, match="model_call_budget"):
        access.begin("openai")
    with pytest.raises(PaidAccessError, match="query_budget"):
        access.begin("tavily")


def test_prior_web_history_is_loaded_from_a_completed_run_ledger(tmp_path):
    root = tmp_path / "paid-tests"
    previous_directory = root / "runs" / str(UUID(int=1)) / "web-expanded"
    previous_directory.mkdir(parents=True)
    (previous_directory / "report.json").write_text(
        json.dumps({"stage": "web-expanded", "status": "completed"}), encoding="utf-8"
    )
    previous = SearchRun(
        id=UUID(int=1),
        mode="live",
        started_at=datetime(2026, 12, 21, 18, tzinfo=UTC),
        steps=[{"tool": "search_web", "query": "AI opportunity", "source_hosts": ["jobs.example"]}],
    )
    SearchLedger(RunHistory(previous_directory / "assessments.sqlite3")).save(previous)

    report_only_directory = root / "runs" / str(UUID(int=3)) / "web"
    report_only_directory.mkdir(parents=True)
    report_only_run = SearchRun(
        id=UUID(int=3),
        mode="live",
        started_at=datetime(2026, 12, 21, 19, tzinfo=UTC),
        steps=[
            {
                "tool": "search_web",
                "query": "new role language",
                "source_hosts": ["careers.example"],
            }
        ],
    )
    report_result = report_only_run.model_dump(mode="json")
    report_result["candidates"] = []
    (report_only_directory / "report.json").write_text(
        json.dumps(
            {
                "stage": "web",
                "status": "partial",
                "result": report_result,
            }
        ),
        encoding="utf-8",
    )

    current_directory = root / "runs" / str(UUID(int=2)) / "web-expanded"
    current_directory.mkdir(parents=True)
    loaded = paid_test.prior_web_search_history(current_directory)

    assert [run.id for run in loaded] == [report_only_run.id, previous.id]
    assert SearchSession._history_summary(loaded[0])["source_hosts"] == ["careers.example"]
    assert SearchSession._history_summary(loaded[1])["source_hosts"] == ["jobs.example"]


def test_missing_search_usage_stops_with_reservation_held(monkeypatch):
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(
            200,
            json={
                "id": "resp_missing_usage",
                "status": "completed",
                "created_at": 0,
                "model": "gpt-6-luna",
                "output": [
                    {
                        "type": "function_call",
                        "name": "read_user_profile",
                        "arguments": "{}",
                        "id": "fc_missing_usage",
                        "call_id": "call_missing_usage",
                        "status": "completed",
                    }
                ],
            },
        )

    mock_openai(monkeypatch, respond)
    sample = json.loads(paid_test.GOLD.read_text(encoding="utf-8"))["bachelor"]
    events = []
    access = PaidAccess("corpus", events.append)
    token = active_paid_access.set(access)
    try:
        run = asyncio.run(paid_test.run_policy("adaptive", settings(), sample, True))
    finally:
        active_paid_access.reset(token)

    assert len(requests) == 1 and run.model_calls == 1 and run.tokens is None
    assert run.status == "partial" and run.stop_reason == "openai_usage_unavailable"
    assert run.queries == 0 and access.failed == "openai_usage_unavailable"
    reserved, settled = [event for event in events if event["event"].startswith("model_budget_")]
    assert reserved["block_reason"] is None and settled["released_reservation_tokens"] == 0
    assert settled["remaining_tokens"] == 60000 - reserved["total_reserved_tokens"]


def test_tool_stage_sends_one_pinned_response_and_consumes_its_receipt(tmp_path, monkeypatch):
    requests = []

    def respond(request):
        requests.append(json.loads(request.content))
        return httpx.Response(
            200,
            headers={"x-request-id": "request-fixture"},
            json={
                "id": "resp_mock",
                "status": "completed",
                "created_at": 0,
                "model": "gpt-6-luna",
                "usage": {
                    "input_tokens": 100,
                    "output_tokens": 40,
                    "total_tokens": 140,
                    "input_tokens_details": {"cached_tokens": 20},
                    "output_tokens_details": {"reasoning_tokens": 30},
                },
                "output": [
                    {
                        "type": "function_call",
                        "name": "confirm_connection",
                        "arguments": '{"value":"route"}',
                        "id": "fc_fixture",
                        "call_id": "call_fixture",
                        "status": "completed",
                    }
                ],
            },
        )

    mock_openai(monkeypatch, respond)
    config = settings(openai_max_output_tokens=768)
    report = asyncio.run(paid_test.execute_stage("tool", "tool", tmp_path, config))
    assert report["status"] == "completed" and report["result"]["verified_locally"]
    assert report["model_calls"] == len(requests) == 1 and report["search_api_calls"] == 0
    assert requests[0]["model"] == "gpt-6-luna" and requests[0]["reasoning"] == {"effort": "medium"}
    assert requests[0]["max_output_tokens"] == 768 and requests[0]["store"] is False
    assert (
        report["usage"]["reasoning_tokens"] == 30 and report["usage"]["cached_input_tokens"] == 20
    )
    assert report["estimated_cost"]["estimated_total"] == 0.0000282
    audit = (tmp_path / "tool" / "audit.jsonl").read_text(encoding="utf-8")
    assert "request-fixture" in audit and "mock-openai" not in audit
    with pytest.raises(PaidAccessError, match="already has an attempt"):
        asyncio.run(paid_test.execute_stage("tool", "tool", tmp_path, config))
    assert len(requests) == 1


def test_http_failure_is_not_retried_or_followed_automatically(tmp_path, monkeypatch):
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(429, json={"error": {"message": "mock provider rate limit"}})

    mock_openai(monkeypatch, respond)
    config = settings(openai_max_output_tokens=768)
    report = asyncio.run(paid_test.execute_stage("tool", "tool", tmp_path, config))
    assert report["status"] == "failed" and report["failure"] == "openai_http_429"
    assert report["model_calls"] == len(requests) == 1
    assert report["estimated_cost"]["estimated_total"] is None
    assert not (tmp_path / "corpus").exists()
    with pytest.raises(PaidAccessError, match="matching --approve-stage"):
        asyncio.run(paid_test.execute_stage("corpus", None, tmp_path, config))
    paid_test.check_stage(tmp_path, "corpus", "corpus")


def test_configured_langsmith_does_not_transmit_or_claim_a_stage(tmp_path, monkeypatch):
    client = AsyncMock(side_effect=AssertionError("LangSmith must stay local"))
    monkeypatch.setattr("app.agents.model.Client", client)
    config = settings(langsmith_tracing=True, langsmith_api_key="mock-langsmith")
    with model_tracing(config):
        pass
    with pytest.raises(PaidAccessError, match="LangSmith upload is disabled"):
        asyncio.run(paid_test.execute_stage("tool", "tool", tmp_path, config))
    client.assert_not_called()
    assert not (tmp_path / "tool").exists()


def test_stage_two_runs_only_adaptive_and_not_a_paid_comparison(tmp_path, monkeypatch):
    prior = tmp_path / "tool"
    prior.mkdir()
    (prior / "report.json").write_text('{"status":"completed"}', encoding="utf-8")

    async def adaptive(policy, settings, sample, live, *, run_id=None):
        assert policy == "adaptive" and live and "eligible" in sample
        active_paid_access.get().begin("openai")
        return SearchRun(id=run_id or UUID(int=1), mode="live", status="completed", queries=1)

    runner = AsyncMock(side_effect=adaptive)
    monkeypatch.setattr(paid_test, "run_policy", runner)
    report = asyncio.run(paid_test.execute_stage("corpus", "corpus", tmp_path, settings()))
    runner.assert_awaited_once()
    assert report["status"] == "completed" and report["model_calls"] == 1
    assert report["search_api_calls"] == 0 and report["result"]["source"] == "synthetic_corpus"


def test_explicit_new_run_id_preserves_failed_web_expanded_receipt(tmp_path, monkeypatch):
    for previous in ("tool", "corpus", "web"):
        directory = tmp_path / previous
        directory.mkdir()
        (directory / "report.json").write_text('{"status":"partial"}', encoding="utf-8")

    failed_directory = tmp_path / "web-expanded"
    failed_directory.mkdir()
    failed_report = failed_directory / "report.json"
    failed_report.write_text('{"status":"failed","failure":"openai_OpenAIConnectionError"}')
    failed_audit = failed_directory / "audit.jsonl"
    failed_audit.write_text('{"event":"preserve-this"}\n', encoding="utf-8")
    original_report = failed_report.read_bytes()
    original_audit = failed_audit.read_bytes()
    run_id = UUID("9ed9f40f-6b4b-4c18-a969-b6d76e8bfa20")
    attempted = []

    async def simulated_web(_settings, directory, _sample, *, expanded, run_id=None):
        assert expanded and run_id is not None
        attempted.append(directory)
        active_paid_access.get().begin("openai")
        active_paid_access.get().openai_usage.append(
            {
                "input_tokens": 100,
                "output_tokens": 40,
                "reasoning_tokens": 5,
                "cached_input_tokens": 0,
                "cache_write_tokens": 0,
            }
        )
        active_paid_access.get().begin("tavily")
        active_paid_access.get().tavily_credits.append(1)
        return SearchRun(id=run_id, mode="live", status="completed", queries=1)

    monkeypatch.setattr(paid_test, "web_stage", simulated_web)
    with pytest.raises(PaidAccessError, match="matching --approve-run-id"):
        asyncio.run(
            paid_test.execute_stage(
                "web-expanded", "web-expanded", tmp_path, settings(), run_id=run_id
            )
        )
    assert not (tmp_path / "runs" / str(run_id)).exists()

    report = asyncio.run(
        paid_test.execute_stage(
            "web-expanded",
            "web-expanded",
            tmp_path,
            settings(),
            run_id=run_id,
            run_approval=run_id,
        )
    )
    new_directory = tmp_path / "runs" / str(run_id) / "web-expanded"
    assert report["status"] == "completed" and report["run_id"] == str(run_id)
    assert attempted == [new_directory]
    assert failed_report.read_bytes() == original_report
    assert failed_audit.read_bytes() == original_audit
    with pytest.raises(PaidAccessError, match="already has an attempt receipt"):
        asyncio.run(
            paid_test.execute_stage(
                "web-expanded",
                "web-expanded",
                tmp_path,
                settings(),
                run_id=run_id,
                run_approval=run_id,
            )
        )


def test_tavily_failure_stops_queued_provider_calls(monkeypatch):
    async def fail(*_args):
        await asyncio.sleep(0)
        raise SourceError("http_429")

    outbound = AsyncMock(side_effect=fail)
    monkeypatch.setattr("app.search_provider.request_json", outbound)

    async def capture():
        access = PaidAccess("web", lambda _: None)
        token = active_paid_access.set(access)
        try:
            provider = TavilyProvider(settings())
            errors = await asyncio.gather(
                provider.search("one", 5), provider.search("two", 5), return_exceptions=True
            )
            return access, errors
        finally:
            active_paid_access.reset(token)

    access, errors = asyncio.run(capture())
    assert all(isinstance(error, PaidAccessError) for error in errors)
    outbound.assert_awaited_once()
    assert access.search_calls == 1 and access.failed == "tavily_http_429"


def test_wrong_model_and_excess_search_budget_stop_before_provider():
    log = []
    access = PaidAccess("web", log.append)
    token = active_paid_access.set(access)
    try:
        request = httpx.Request(
            "POST",
            "https://api.openai.com/v1/responses",
            json={
                "model": "gpt-6.3-astra",
                "max_output_tokens": 3072,
                "reasoning": {"effort": "medium"},
                "store": False,
                "service_tier": "default",
            },
        )
        with pytest.raises(PaidAccessError, match="outside_approved_policy"):
            before_openai(request)
        assert access.model_calls == 0
        for _ in range(PAID_SEARCH_LIMITS["search_max_queries"]):
            access.begin("tavily")
        with pytest.raises(PaidAccessError, match="query_budget"):
            access.begin("tavily")
    finally:
        active_paid_access.reset(token)


def test_luna_output_cap_allows_expanded_structured_response_and_stays_bounded():
    for output_tokens, allowed in ((8192, True), (8193, False)):
        access = PaidAccess("web-expanded", lambda _event: None)
        token = active_paid_access.set(access)
        request = httpx.Request(
            "POST",
            "https://api.openai.com/v1/responses",
            json={
                "model": "gpt-6-luna",
                "max_output_tokens": output_tokens,
                "reasoning": {"effort": "medium"},
                "store": False,
                "service_tier": "default",
            },
        )
        try:
            if allowed:
                before_openai(request)
                assert access.model_calls == 1
            else:
                with pytest.raises(PaidAccessError, match="outside_approved_policy"):
                    before_openai(request)
                assert access.model_calls == 0
        finally:
            active_paid_access.reset(token)
