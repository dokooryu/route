import asyncio
import json
import time
from datetime import date
from itertools import count
from unittest.mock import AsyncMock

from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI
from scripted_model import evidence, manage, personalize, requirement, role
from test_demo import headers

from app.agents.workflow import MANAGER_PROMPT, PERSONAL_PROMPT, PROVISIONAL_PROMPT
from app.broad_search import GAP_PROMPT, BroadSearch
from app.config import Settings
from app.deadline_evidence import application_dates, recruitment_signal
from app.main import create_app
from app.schemas.workspace import PostingInput
from app.search import SearchRequest, SearchRun
from app.search_provider import Capture, Hit

SOURCE = "https://careers.example.test/jobs/backend"
UNCONFIRMED = "https://board.example.test/jobs/backend"


def test_gap_context_includes_query_outcomes_and_recent_search_summary():
    prior = SearchRun(
        mode="live",
        status="partial",
        stop_reason="search_execution_error",
        queries=2,
        hits=5,
        duplicates=3,
    )
    search = BroadSearch(
        Settings(_env_file=None),
        SearchRequest(keywords=["backend"]),
        AsyncMock(),
        {"preferred_roles": ["backend"]},
        [],
        [prior],
        AsyncMock(),
        model=None,
        tracked=[],
    )
    item = search.add(
        Hit(
            url=SOURCE,
            title="Backend Engineer",
            snippet="Python API development",
        ),
        "junior backend hiring",
    )
    search.run.steps.append(
        {
            "tool": "search_web",
            "query": "junior backend hiring",
            "strategy": "KEYWORD",
            "source_intent": "discover",
            "result_ids": [item.id],
            "duplicates": 2,
            "status": "ok",
            "source_hosts": ["careers.example.test"],
        }
    )

    context = search.gap_context()

    assert context["search_observations"] == [
        {
            "query": "junior backend hiring",
            "strategy": "KEYWORD",
            "source_intent": "discover",
            "include_domains": [],
            "exclude_domains": [],
            "result_count": 3,
            "duplicates": 2,
            "status": "ok",
            "source_hosts": ["careers.example.test"],
        }
    ]
    assert context["recent_search_history"][0]["stop_reason"] == "search_execution_error"
    assert context["recent_search_history"][0]["duplicates"] == 3
    assert context["candidates"][0]["body_status"] == "not_sampled"
    assert context["candidates"][0]["role_match"] is True


def test_collection_dates_use_end_of_the_explicit_application_window():
    window = "지원서 접수: 2026년 12월 14일(월) ~ 12월 27일(일)"
    assert application_dates(window) == {date(2026, 12, 27)}
    assert recruitment_signal(window, date(2026, 12, 22))[0] == "dated_open_window"
    assert recruitment_signal(window, date(2026, 12, 10))[0] == "future_open_window"
    assert recruitment_signal(window, date(2026, 12, 28))[0] == "past_deadline_evidence"
    assert recruitment_signal(window + "\n모집 종료", date(2026, 12, 22))[0] == "conflicting_status_evidence"
    assert recruitment_signal("게시일: 2026년 12월 1일", date(2026, 12, 22))[0] == "unknown"


def test_broad_search_keeps_capturing_until_a_posting_body_is_available():
    async def fetch(hit):
        if hit.url != SOURCE:
            return Capture(status="listing")
        return Capture(
            status="ok",
            requested_url=hit.url,
            posting=PostingInput(source_url=SOURCE, documents=[{"text": "필수: 학사 이상"}]),
        )

    provider = AsyncMock()
    provider.fetch.side_effect = fetch
    verify = AsyncMock(return_value=("unverified", "추가 검증 필요", None))
    search = BroadSearch(
        Settings(_env_file=None, search_max_pages=4, search_max_verifications=1),
        SearchRequest(live=True),
        provider,
        {},
        [],
        [],
        verify,
        official_domains={"careers.example.test"},
        model=None,
        tracked=[],
    )
    for url in ("https://careers.example.test/listing", "https://careers.example.test/faq", SOURCE):
        search.add(Hit(url=url, title="채용"), "개발 채용")

    asyncio.run(search.investigate([]))

    assert search.run.pages == 3
    verify.assert_awaited_once_with(search.run.candidates["job_3"])


def test_collect_verify_monitor_and_approve(tmp_path, monkeypatch):
    date = "2099-03-31"
    suffix = ""
    schema_errors = 0
    transport_calls = []
    ids = count()

    def body():
        return f"# API 개발\n필수: 학사 이상\n마감: {date} 18:00 KST{suffix}"

    async def request(endpoint, payload, _headers, **_kwargs):
        transport_calls.append(endpoint)
        if endpoint.startswith("https://api.tavily.com"):
            return {
                "usage": {"credits": 1},
                "results": [
                    {"url": SOURCE, "title": "API 개발"},
                    {"url": SOURCE + "?utm_source=tracking", "title": "API 개발"},
                    {"url": UNCONFIRMED, "title": "API 개발"},
                ],
            }
        url = payload["url"]
        return {
            "status": "ok",
            "requested_url": url,
            "posting": {
                "source_url": url,
                "company": "가상 기업",
                "title": "API 개발",
                "documents": [{"url": url, "text": body(), "origin": "public_page"}],
            },
        }

    async def generate(_model, messages, **_kwargs):
        nonlocal schema_errors
        prompt = next(msg.text for msg in messages if isinstance(msg, SystemMessage))
        human = next(msg.text for msg in messages if isinstance(msg, HumanMessage))
        tool_messages = [msg for msg in messages if isinstance(msg, ToolMessage)]
        if GAP_PROMPT.strip() in prompt:
            name, args = (
                "GapPlan",
                {
                    "reason": "다른 표현을 확인합니다.",
                    "queries": ["주니어 API 채용"],
                    "candidate_ids": ["job_1"],
                },
            )
        elif MANAGER_PROMPT.strip() in prompt:
            name, args = manage(messages)
        elif PERSONAL_PROMPT.strip() in prompt:
            name, args = personalize(messages)
        else:
            provisional = PROVISIONAL_PROMPT.strip() in prompt
            doc = "platform_summary" if provisional else json.loads(human)["document_id"]
            if not provisional and not tool_messages:
                name, args = "read_official_jd", {"document_id": doc}
            else:
                name = "VerificationResult"
                item = role(
                    doc, "# API 개발", "api", [requirement(doc, "필수: 학사 이상", "degree")]
                )
                item["employment_type"] = None
                if not provisional and not schema_errors:
                    item["role_id"] = "3_api"
                    schema_errors += 1
                elif any(msg.name == "VerificationResult" for msg in tool_messages):
                    assert any("string_pattern_mismatch" in msg.text for msg in tool_messages)
                    schema_errors += 1
                args = {
                    "status": "uncertain" if provisional else "verified",
                    "roles": [item],
                    "common_required": [],
                    "common_preferred": [],
                    "conflicts": [],
                    "uncertainties": ["발행처 미확인"] if provisional else [],
                    "deadline": {
                        "status": "scheduled",
                        "date": date,
                        "time": "18:00",
                        "timezone": "Asia/Seoul",
                        "evidence": [evidence(doc, f"마감: {date} 18:00 KST")],
                    },
                }
        return ChatResult(
            generations=[
                ChatGeneration(
                    message=AIMessage(
                        content="",
                        tool_calls=[{"name": name, "args": args, "id": f"call_{next(ids)}"}],
                        usage_metadata={"input_tokens": 10, "output_tokens": 3, "total_tokens": 13},
                    )
                )
            ]
        )

    def wait(client, run_id):
        for _ in range(300):
            view = client.get("/demo/search").json()
            run = next((item for item in view["runs"] if item["id"] == run_id), None)
            if run and run["status"] != "running":
                return run
            time.sleep(0.02)
        raise AssertionError("Search did not complete")

    def start(client, collect=False):
        response = client.post("/demo/search", json={"live": True, "collect_only": collect})
        assert response.status_code == 202, response.text
        return wait(client, response.json()["id"])

    monkeypatch.setattr("app.search_provider.request_json", request)
    monkeypatch.setattr(ChatOpenAI, "_agenerate", generate)
    settings = Settings(
        _env_file=None,
        agent_state_path=tmp_path / "live-fixture.sqlite3",
        agent_demo_live_budget_usd=0.40,
        search_max_pages=2,
        search_official_domains="careers.example.test",
        openai_api_key="fixture-only",
        tavily_api_key="fixture-only",
        route_agent_demo_token="fixture-secret-used-only-by-this-test",
    )
    with TestClient(create_app(settings), headers=headers(settings)) as client:
        assert (
            client.post(
                "/demo/profile",
                json={
                    "education": "학사 졸업",
                    "preferred_roles": ["API 개발"],
                    "skills": ["Python"],
                    "career_goals": ["플랫폼 개발"],
                },
            ).status_code
            == 202
        )
        collection = start(client, collect=True)
        assert collection["stop_reason"] == "collection_complete"
        assert len(collection["pool"]) == 2
        assert collection["duplicates"] > 0
        assert collection["model_calls"] == 0
        assert any(url.endswith("/search-source") for url in transport_calls)
        assert all(item["body_status"] == "ok" for item in collection["pool"])
        response = client.post(f"/demo/search/{collection['id']}/verify")
        assert response.status_code == 202, response.text
        verified = wait(client, response.json()["id"])
        assert verified["collection_id"] == collection["id"]
        assert verified["queries"] == 0 and verified["tavily_credits"] == 0
        assert any(item["body_characters"] for item in verified["pool"])
        state = client.get("/demo/state").json()
        assert not state["jobs"]
        assert len(state["approvals"]) == 1
        assert schema_errors == 2
        results = [item["assessment"] for item in state["runs"]]
        assert any(
            item["source_status"] == "unverified" and item["decision"]["action"] == "hold"
            for item in results
        )
        suffix = "\n공고 안내 문구가 정리되었습니다."
        unchanged = start(client)
        assert any(item["outcome"] == "duplicate" for item in unchanged["candidates"])
        before_approval = client.get("/demo/state").json()
        assert not before_approval["jobs"] and len(before_approval["approvals"]) == 1
        approved = client.post(
            f"/demo/approvals/{state['approvals'][0]['run_id']}", json={"decision": "approve"}
        ).json()
        assert approved["status"] == "completed"

        repeated = start(client)
        assert any(step["tool"] == "gap_recovery" for step in repeated["steps"])
        assert any(item["outcome"] == "duplicate" for item in repeated["candidates"])
        assert len(client.get("/demo/state").json()["approvals"]) == 1

        date = "2099-04-07"
        changed = start(client)
        assert any(item["outcome"] == "eligible" for item in changed["candidates"])
        state = client.get("/demo/state").json()
        update = next(item for item in state["approvals"] if item["action"] == "update")
        assert state["jobs"][0]["deadlineDate"] == "2099-03-31"
        applied = client.post(
            f"/demo/approvals/{update['run_id']}", json={"decision": "approve"}
        ).json()
        assert applied["calendar_job_id"] == approved["calendar_job_id"]
        jobs = client.get("/demo/state").json()["jobs"]
        assert len(jobs) == 1 and jobs[0]["deadlineDate"] == "2099-04-07"

        date = "2099-03-31"
        restored = start(client)
        assert any(item["outcome"] == "eligible" for item in restored["candidates"])
        state = client.get("/demo/state").json()
        assert any(
            item["status"] == "pending" and item["draft"]["deadlineDate"] == date
            for item in state["approvals"]
        )
        assert state["jobs"][0]["deadlineDate"] == "2099-04-07"
