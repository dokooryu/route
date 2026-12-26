"""Run one user-approved paid test stage, with a persistent one-attempt receipt."""

import argparse
import asyncio
import json
import sqlite3
from contextlib import closing
from datetime import UTC, datetime
from pathlib import Path
from time import perf_counter
from uuid import UUID, uuid4

import httpx
from langchain_core.tools import tool
from pydantic import SecretStr

from app.agents.evaluation import AgentManager
from app.agents.model import (
    ModelOutputError,
    check_model_output,
    make_chat_model,
    missing_model_settings,
    model_tracing,
)
from app.config import (
    GPT6_OUTPUT_DEFAULTS,
    PAID_SEARCH_LIMITS,
    PAID_TEST_EFFORT,
    PAID_TEST_MODEL,
    SERVICE_ROOT,
    Settings,
)
from app.demo import DemoRepository, ReplaySession
from app.paid_access import (
    STAGES,
    TOOL_OUTPUT_LIMIT,
    WEB_STAGES,
    PaidAccess,
    PaidAccessError,
    active_paid_access,
    stage_limits,
)
from app.public_job_evaluation import run_public_job_evaluation
from app.repositories.approval import ApprovalStore
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.workspace import ProfileInput
from app.search import SearchLedger, SearchRequest, SearchRun, SearchSession
from app.search_benchmark import GOLD, run_policy
from app.search_budget import ModelBudget, active_budget
from app.search_provider import TavilyProvider

STATE_PATH = SERVICE_ROOT / ".agent-state" / "paid-tests"


def timestamp() -> str:
    return datetime.now(UTC).isoformat()


def read_status(directory: Path) -> str:
    if not directory.exists():
        return "not_started"
    report = directory / "report.json"
    return (
        json.loads(report.read_text(encoding="utf-8"))["status"] if report.exists() else "claimed"
    )


def attempt_directory(root: Path, stage: str, run_id: UUID | None = None) -> Path:
    return root / stage if run_id is None else root / "runs" / str(run_id) / stage


def prior_web_search_history(directory: Path, limit: int = 3) -> list[SearchRun]:
    """Load recent live search summaries from completed web-stage run ledgers."""
    root = (
        directory.parent.parent.parent
        if directory.parent.parent.name == "runs"
        else directory.parent
    )
    current = directory.resolve()
    stage_directories = [root / stage for stage in WEB_STAGES]
    run_root = root / "runs"
    if run_root.is_dir():
        stage_directories.extend(
            attempt / stage for attempt in run_root.iterdir() for stage in WEB_STAGES
        )

    recent: dict[UUID, SearchRun] = {}
    for stage_directory in stage_directories:
        if not stage_directory.is_dir() or stage_directory.resolve() == current:
            continue
        report_path = stage_directory / "report.json"
        ledger_path = stage_directory / "assessments.sqlite3"
        if not report_path.is_file():
            continue
        try:
            report = json.loads(report_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if report.get("status") not in {"completed", "partial"}:
            continue
        runs = []
        if ledger_path.is_file():
            try:
                with closing(
                    sqlite3.connect(
                        ledger_path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5
                    )
                ) as db:
                    row = db.execute(
                        "SELECT payload FROM search_runs WHERE scope=? ORDER BY rowid DESC LIMIT 1",
                        ("evaluation",),
                    ).fetchone()
                if row:
                    runs = [SearchRun.model_validate_json(row[0])]
            except (OSError, ValueError, sqlite3.Error):
                runs = []
        if not runs and isinstance(report.get("result"), dict):
            try:
                result = dict(report["result"])
                candidates = result.get("candidates")
                if isinstance(candidates, list):
                    result["candidates"] = {
                        item["id"]: item
                        for item in candidates
                        if isinstance(item, dict) and item.get("id")
                    }
                runs = [SearchRun.model_validate(result)]
            except (TypeError, ValueError):
                continue
        for run in runs:
            if run.mode == "live":
                recent[run.id] = run
    return sorted(recent.values(), key=lambda run: run.started_at, reverse=True)[:limit]


def check_stage(
    root: Path,
    stage: str,
    approval: str | None,
    run_id: UUID | None = None,
    run_approval: UUID | None = None,
) -> None:
    if approval != stage:
        raise PaidAccessError("An explicit matching --approve-stage is required for each stage.")
    if run_id is None:
        if run_approval is not None:
            raise PaidAccessError("--approve-run-id requires a new --run-id.")
        if read_status(root / stage) != "not_started":
            raise PaidAccessError("This stage already has an attempt receipt. It cannot run again.")
    else:
        if run_approval != run_id:
            raise PaidAccessError(
                "An explicit matching --approve-run-id is required for a new run ID."
            )
        if (root / "runs" / str(run_id)).exists():
            raise PaidAccessError("This run ID already has an attempt receipt. Choose a new ID.")
    if any(
        read_status(root / previous) not in {"completed", "partial", "failed"}
        for previous in STAGES[: STAGES.index(stage)]
    ):
        raise PaidAccessError("Wait for the preceding stages' reports before starting this stage.")


def stage_settings(stage: str, frontend_port: int) -> Settings:
    settings = Settings(
        openai_model=PAID_TEST_MODEL,
        openai_reasoning_effort=PAID_TEST_EFFORT,
        openai_max_output_tokens=(
            TOOL_OUTPUT_LIMIT if stage == "tool" else GPT6_OUTPUT_DEFAULTS[PAID_TEST_MODEL]
        ),
        langsmith_tracing=False,
        route_search_fetch_port=frontend_port,
        **stage_limits(stage),
    )
    missing = missing_model_settings(settings)
    if stage in WEB_STAGES:
        if not settings.tavily_api_key or not settings.tavily_api_key.get_secret_value().strip():
            missing.append("TAVILY_API_KEY")
        if not settings.route_agent_demo_token:
            path = SERVICE_ROOT / ".agent-state" / "local-gateway.token"
            if path.is_file():
                settings.route_agent_demo_token = SecretStr(
                    path.read_text(encoding="utf-8").strip()
                )
        if (
            not settings.route_agent_demo_token
            or len(settings.route_agent_demo_token.get_secret_value()) < 32
        ):
            missing.append("ROUTE_AGENT_DEMO_TOKEN (start the local demo launcher)")
    if missing:
        raise PaidAccessError("Missing settings: " + ", ".join(missing))
    return settings


def check_local_capture(settings: Settings) -> None:
    """Confirm the token and loopback route using an empty body, without fetching a page."""
    try:
        with httpx.Client(trust_env=False, timeout=2) as client:
            response = client.post(
                f"http://127.0.0.1:{settings.route_search_fetch_port}/api/agent-demo/search-source",
                headers={"X-Route-Demo-Token": settings.route_agent_demo_token.get_secret_value()},
                json={},
            )
        ready = response.is_success and response.json().get("status") == "unsupported"
    except (httpx.HTTPError, ValueError, AttributeError):
        ready = False
    if not ready:
        raise PaidAccessError(
            "The local capture gateway is unavailable or the token does not match."
        )


async def tool_stage(settings: Settings, trace_id) -> dict:
    @tool
    def confirm_connection(value: str) -> dict:
        """Return whether the supplied ROUTE connection probe string is correct."""
        return {"connected": value == "route"}

    with model_tracing(settings):
        response = (
            await make_chat_model(settings)
            .bind_tools(
                [confirm_connection],
                tool_choice="confirm_connection",
            )
            .ainvoke(
                "Call confirm_connection once with value 'route'.", config={"run_id": trace_id}
            )
        )
    check_model_output(response)
    if len(response.tool_calls) != 1 or response.tool_calls[0]["name"] != confirm_connection.name:
        raise PaidAccessError("unexpected_smoke_tool_call")
    result = confirm_connection.invoke(response.tool_calls[0]["args"])
    if not result["connected"]:
        raise PaidAccessError("unexpected_smoke_tool_arguments")
    return {"status": "completed", "tool": confirm_connection.name, "verified_locally": True}


async def web_stage(
    settings: Settings,
    directory: Path,
    sample: dict,
    *,
    expanded: bool = False,
    run_id: UUID | None = None,
):
    fixture = FixtureRepository()
    history = RunHistory(directory / "assessments.sqlite3")
    repository = DemoRepository(fixture.root, history)
    profile = dict(sample["profile"])
    if expanded:
        profile.update(
            graduation_status="graduated",
            preferred_career_levels=["신입"],
            preferred_employment_types=["정규직", "인턴"],
            preferred_regions=["한국"],
        )
    repository.write_profile(ProfileInput.model_validate(profile))
    manager = AgentManager(settings, repository, history)
    replay = ReplaySession(
        history,
        repository,
        ApprovalStore(history, repository, settings.openai_model),
        manager,
        asyncio.Lock(),
    )

    async def verify(item):
        return await replay.verify_search_hit(item, live=True, scripted=False)

    domains = {
        domain.strip().lower()
        for domain in settings.search_official_domains.split(",")
        if domain.strip()
    }
    search_history = prior_web_search_history(directory)
    session = SearchSession(
        settings,
        SearchRequest(keywords=["AI Agent", "개발", "채용"], live=True),
        TavilyProvider(settings),
        profile,
        [],
        search_history,
        verify,
        official_domains=domains,
        run_id=run_id,
    )
    if search_history:
        session.record(
            "prior_search_history_loaded",
            run_ids=[str(run.id) for run in search_history],
            count=len(search_history),
        )
    run = await session.adaptive(make_chat_model(settings), tracing=settings.langsmith_tracing)
    SearchLedger(history).save(run)
    return run


def totals(access: PaidAccess) -> tuple[dict, dict]:
    measured = {}
    for field in (
        "input_tokens",
        "output_tokens",
        "reasoning_tokens",
        "cached_input_tokens",
        "cache_write_tokens",
    ):
        values = [row[field] for row in access.openai_usage]
        measured[field] = (
            sum(values)
            if len(values) == access.model_calls and all(value is not None for value in values)
            else None
        )
    input_tokens, output_tokens = measured["input_tokens"], measured["output_tokens"]
    openai = None
    if input_tokens is not None and output_tokens is not None:
        cached = measured["cached_input_tokens"] or 0
        written = measured["cache_write_tokens"] or 0
        openai = round(
            (
                max(0, input_tokens - cached - written) * 0.10
                + cached * 0.01
                + written * 0.125
                + output_tokens * 0.50
            )
            / 1_000_000,
            8,
        )
    credits = (
        sum(access.tavily_credits)
        if len(access.tavily_credits) == access.search_calls
        and all(credit is not None for credit in access.tavily_credits)
        else None
    )
    tavily = round((access.search_calls if credits is None else credits) * 0.008, 6)
    return measured, {
        "currency": "USD",
        "openai_standard": openai,
        "tavily_pay_as_you_go": tavily,
        "tavily_reported_credits": credits,
        "estimated_total": round(openai + tavily, 8) if openai is not None else None,
    }


async def execute_stage(
    stage: str,
    approval: str | None,
    root: Path,
    settings: Settings,
    *,
    run_id: UUID | None = None,
    run_approval: UUID | None = None,
) -> dict:
    check_stage(root, stage, approval, run_id, run_approval)
    if settings.langsmith_tracing:
        raise PaidAccessError(
            "The paid test protocol records locally. LangSmith upload is disabled."
        )
    directory = attempt_directory(root, stage, run_id)
    try:
        directory.mkdir(parents=True)
    except FileExistsError as exc:
        raise PaidAccessError("This stage or run ID has already been claimed.") from exc

    def audit(event: dict) -> None:
        with (directory / "audit.jsonl").open("a", encoding="utf-8") as log:
            log.write(json.dumps({"at": timestamp(), **event}, ensure_ascii=False) + "\n")

    access = PaidAccess(stage, audit)
    token = active_paid_access.set(access)
    started = perf_counter()
    trace_id = run_id or uuid4()
    result = {"status": "failed"}
    audit(
        {
            "event": "stage_claimed",
            "stage": stage,
            "run_id": str(trace_id),
            "policy": stage_limits(stage),
            "model": PAID_TEST_MODEL,
            "reasoning_effort": PAID_TEST_EFFORT,
            "langsmith": settings.langsmith_tracing,
        }
    )
    try:
        if stage == "tool":
            result = await tool_stage(settings, trace_id)
        elif stage == "public-jd":
            budget_token = active_budget.set(
                ModelBudget(settings.search_max_model_calls, settings.search_max_tokens)
            )
            try:
                result = await run_public_job_evaluation(settings, directory, access)
            finally:
                active_budget.reset(budget_token)
        else:
            sample = json.loads(GOLD.read_text(encoding="utf-8"))["bachelor"]
            run = (
                await run_policy("adaptive", settings, sample, True, run_id=run_id)
                if stage == "corpus"
                else await web_stage(
                    settings,
                    directory,
                    sample,
                    expanded=stage == "web-expanded",
                    run_id=run_id,
                )
            )
            trace_id = run.id
            result = run.view()
            if stage == "corpus":
                result["source"] = "synthetic_corpus"
            else:
                result["source"] = "tavily_and_public_pages"
        if result["status"] == "completed":
            if access.model_calls < 1 or (stage == "tool" and access.model_calls != 1):
                access.fail("approved_model_call_missing")
            elif stage == "corpus" and not result.get("queries"):
                access.fail("corpus_search_not_executed")
            elif stage in WEB_STAGES and not access.search_calls:
                access.fail("web_search_not_executed")
            elif stage == "public-jd" and len(result.get("assessment_events", [])) != 5:
                access.fail("public_jd_event_count_mismatch")
    except PaidAccessError as exc:
        access.fail(str(exc))
    except ModelOutputError as exc:
        access.fail(exc.code.lower())
    except Exception as exc:
        access.fail(type(exc).__name__)
    finally:
        active_paid_access.reset(token)
        usage, costs = totals(access)
        report = {
            "stage": stage,
            "status": "failed" if access.failed else result["status"],
            "failure": access.failed,
            "model": PAID_TEST_MODEL,
            "reasoning_effort": PAID_TEST_EFFORT,
            "api": "responses",
            "model_calls": access.model_calls,
            "search_api_calls": access.search_calls,
            "elapsed_ms": round((perf_counter() - started) * 1000, 2),
            "usage": usage,
            "estimated_cost": costs,
            "run_id": str(trace_id),
            "result": result,
        }
        if stage == "web-expanded":
            baseline = json.loads((root / "web" / "report.json").read_text(encoding="utf-8"))
            report["web_comparison"] = {
                "baseline": web_metrics(baseline, "web"),
                "expanded": web_metrics(report, stage),
                "changes_include_context_and_profile": True,
            }
        pending = directory / "report.tmp"
        pending.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        pending.replace(directory / "report.json")
    return report


def web_metrics(report: dict, stage: str) -> dict:
    result = report.get("result") or {}
    candidates = result.get("candidates", [])
    usage = report.get("usage") or {}
    used = (usage.get("input_tokens"), usage.get("output_tokens"))
    return {
        "status": report.get("status"),
        "stop_reason": result.get("stop_reason") or report.get("failure"),
        "limits": stage_limits(stage),
        "model_calls": report.get("model_calls"),
        "search_api_calls": report.get("search_api_calls"),
        "usage": usage,
        "total_tokens": sum(used) if None not in used else None,
        "estimated_cost_usd": (report.get("estimated_cost") or {}).get("estimated_total"),
        "candidate_urls": len(candidates),
        "detailed_verifications": result.get("verifications", 0),
        "eligible_opportunities": sum(item.get("outcome") == "eligible" for item in candidates),
        "elapsed_ms": report.get("elapsed_ms"),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=("plan", *STAGES))
    parser.add_argument("--approve-stage", choices=STAGES)
    parser.add_argument("--run-id", type=UUID)
    parser.add_argument("--approve-run-id", type=UUID)
    parser.add_argument("--frontend-port", type=int, default=3000)
    parser.add_argument("--model-call-limit", type=int)
    args = parser.parse_args(argv)
    if args.stage == "plan":
        print(
            json.dumps(
                {
                    "model": PAID_TEST_MODEL,
                    "effort": PAID_TEST_EFFORT,
                    "api": "responses",
                    "search_limits": PAID_SEARCH_LIMITS,
                    "expanded_search_limits": stage_limits("web-expanded"),
                    "tool_max_output_tokens": TOOL_OUTPUT_LIMIT,
                    "stages": {stage: read_status(STATE_PATH / stage) for stage in STAGES},
                },
                indent=2,
            )
        )
        return 0
    if args.model_call_limit is not None:
        if (
            args.stage != "public-jd"
            or not 1 <= args.model_call_limit <= PAID_SEARCH_LIMITS["search_max_model_calls"]
        ):
            parser.error("--model-call-limit is only valid for public-jd and must be 1..20.")
    try:
        check_stage(
            STATE_PATH,
            args.stage,
            args.approve_stage,
            args.run_id,
            args.approve_run_id,
        )
        settings = stage_settings(args.stage, args.frontend_port)
        if args.model_call_limit is not None:
            settings = settings.model_copy(update={"search_max_model_calls": args.model_call_limit})
        if args.stage in WEB_STAGES:
            check_local_capture(settings)
        report = asyncio.run(
            execute_stage(
                args.stage,
                args.approve_stage,
                STATE_PATH,
                settings,
                run_id=args.run_id,
                run_approval=args.approve_run_id,
            )
        )
    except PaidAccessError as exc:
        parser.error(str(exc))
    report_path = attempt_directory(STATE_PATH, args.stage, args.run_id) / "report.json"
    print(f"{args.stage}: {report['status']}. Report: {report_path}")
    return int(report["status"] != "completed")


if __name__ == "__main__":
    raise SystemExit(main())
