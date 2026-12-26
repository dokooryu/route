"""Compare search policies against an explicitly synthetic, frozen search index."""

import argparse
import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from langchain.agents import create_agent
from langchain.agents.structured_output import ToolStrategy
from langchain_core.messages import HumanMessage
from pydantic import BaseModel, Field

from app.agents.model import make_chat_model
from app.benchmark import load_prices
from app.config import SERVICE_ROOT, Settings
from app.repositories.fixture import FixtureRepository
from app.search import SearchRequest, SearchSession, Short
from app.search_budget import enforce_search_budget
from app.search_offline import feedback_terms, initial_queries, offline_model
from app.search_provider import CorpusProvider

GOLD = SERVICE_ROOT / "evaluation" / "search_gold.json"
POLICIES = ("keyword", "static", "rules", "adaptive")


class StaticQueries(BaseModel):
    queries: list[Short] = Field(min_length=1, max_length=12)


async def verify_in_corpus(item, profile):
    capture = item.capture
    if not capture or not capture.fixture_id:
        return "unverified", "가상 자료에 직무 원문이 없습니다.", None
    repository = FixtureRepository()
    job = repository.read_job_candidate(capture.fixture_id)
    references = [
        job.document_id,
        *(source.document_id for source in job.related_documents if source.kind == "attachment"),
    ]
    text = "\n".join(repository.read_original_jd(doc).content for doc in references)
    education = profile.get("education") or ""
    if "필수: 석사 이상" in text and "석사" not in education:
        return "ineligible", "가상 JD에서 요구하는 석사 조건을 충족하지 않습니다.", None
    if "필수: 학사 이상" in text and not any(
        degree in education for degree in ("학사", "석사", "박사")
    ):
        return "unverified", "가상 프로필의 학력이 미확인입니다.", None
    if not ("필수: 학사 이상" in text or "필수: 석사 이상" in text):
        return "unverified", "가상 검증 규칙으로 판정할 수 없는 조건입니다.", None
    return "eligible", "고정 가상 corpus의 상세 근거로 확인했습니다.", None


async def verify_shortlist(session: SearchSession) -> None:
    attempted: set[str] = set()
    while session.run.pages < session.settings.search_max_pages:
        if session.run.verifications >= session.settings.search_max_verifications:
            break
        pending = [item for item in session.run.candidates.values() if item.id not in attempted]
        if not pending:
            break
        pending.sort(key=lambda item: (item.parent is None, "석사 필수" in item.snippet))
        item = pending[0]
        attempted.add(item.id)
        if item.capture is None:
            await session.fetch(item.id)
        if item.capture and item.capture.status == "ok" and item.outcome is None:
            await session.verify(item.id)


async def run_policy(
    policy: str,
    settings: Settings,
    sample: dict,
    live_model: bool,
    *,
    run_id: UUID | None = None,
):
    profile = sample["profile"]
    request = SearchRequest(
        keywords=sample["keywords"], industries=sample["industries"], live=live_model
    )

    async def verifier(item):
        return await verify_in_corpus(item, profile)

    session = SearchSession(
        settings,
        request,
        CorpusProvider(),
        profile,
        sample["known"],
        [],
        verifier,
        run_id=run_id,
    )
    if policy == "adaptive":
        return await session.adaptive(
            make_chat_model(settings) if live_model else offline_model(),
            tracing=live_model and settings.langsmith_tracing,
        )

    async def collect():
        seeds = initial_queries(profile, request.keywords, request.industries)
        queries = seeds[:1] if policy == "keyword" else seeds
        if policy == "static" and live_model:
            planner = create_agent(
                make_chat_model(settings),
                middleware=[enforce_search_budget],
                response_format=ToolStrategy(StaticQueries, handle_errors=False),
                system_prompt="Plan fixed Korean public job search queries using generic skills, job titles and industries. Generate queries once; there are no search results yet. Respect max_queries.",
            )
            result = await planner.ainvoke(
                {
                    "messages": [
                        HumanMessage(
                            content=json.dumps(
                                {
                                    "profile": profile,
                                    "keywords": request.keywords,
                                    "industries": request.industries,
                                    "known_urls": sample["known"],
                                    "max_queries": settings.search_max_queries,
                                },
                                ensure_ascii=False,
                            )
                        )
                    ]
                },
                config={"run_id": session.run.id},
            )
            queries = result["structured_response"].queries
        if policy == "rules":
            step = await session.search(seeds[0], "KEYWORD", "고정 초기 질의", [])
            aliases = feedback_terms(step)
            queries = list(dict.fromkeys([*aliases, *request.industries, *seeds[1:]]))
            if step["duplicates"] > 0 and not aliases:
                queries.insert(0, f"{seeds[0]} site:jobs.example.test")
        for query in queries:
            if session.run.queries >= settings.search_max_queries:
                break
            await session.search(
                query, "REFORMULATE" if policy == "rules" else "KEYWORD", policy, []
            )
        await verify_shortlist(session)
        return "고정 또는 사전 정의한 정책의 후보 검토 완료"

    return await session.execute(collect, tracing=live_model and settings.langsmith_tracing)


def search_checkpoints(run, expected: set[str], max_queries: int) -> list[dict]:
    eligible_steps = {
        step["candidate_id"]: step["searches_so_far"]
        for step in run.steps
        if step["tool"] == "verify_job_candidate" and step.get("outcome") == "eligible"
    }
    checkpoints = []
    for number in range(1, max_queries + 1):
        items = [item for item in run.candidates.values() if item.phase <= number]
        direct = {item.url for item in items if item.parent is None}
        found = {item.url for item in items}
        verified = {item.url for item in items if eligible_steps.get(item.id, number + 1) <= number}
        checkpoints.append(
            {
                "checkpoint": number,
                "searches_executed": min(number, run.queries),
                "direct_urls": sorted(direct),
                "candidate_urls": sorted(found),
                "verified_urls": sorted(verified),
                "direct_candidate_recall": len(direct & expected) / len(expected)
                if expected
                else None,
                "candidate_recall": len(found & expected) / len(expected) if expected else None,
                "verified_recall": len(verified & expected) / len(expected) if expected else None,
            }
        )
    return checkpoints


def metrics(run, expected: set[str], baseline: set[str], rate, *, live_model: bool) -> dict:
    good = {item.url for item in run.candidates.values() if item.outcome == "eligible"}
    found = {item.url for item in run.candidates.values()}
    direct = {item.url for item in run.candidates.values() if item.parent is None}
    excluded = {
        item.url
        for item in run.candidates.values()
        if item.outcome in {"ineligible", "not_relevant"}
    }
    checked = [
        item
        for item in run.candidates.values()
        if item.outcome is not None and item.outcome != "duplicate"
    ]
    correct = good & expected
    cost = None
    if live_model and rate and run.input_tokens is not None and run.output_tokens is not None:
        cost = (
            run.input_tokens * rate["input_per_million"]
            + run.output_tokens * rate["output_per_million"]
        ) / 1_000_000
    duplicates = sum(
        step.get("duplicates", 0) for step in run.steps if step["tool"] == "search_web"
    )
    return {
        "new_verified": len(good),
        "new_over_keyword": len(good - baseline),
        "duplicates_rate": duplicates / run.hits if run.hits else None,
        "ineligible_rate": sum(item.outcome == "ineligible" for item in checked) / len(checked)
        if checked
        else None,
        "false_recommendations": sorted(good - expected),
        "missed_gold": sorted(expected - good),
        "not_found_gold": sorted(expected - found),
        "found_unverified_gold": sorted((expected & found) - good - excluded),
        "found_excluded_gold": sorted(expected & excluded),
        "precision": len(correct) / len(good) if good else None,
        "recall": len(correct) / len(expected) if expected else None,
        "verified_recall": len(correct) / len(expected) if expected else None,
        "candidate_recall": len(found & expected) / len(expected) if expected else None,
        "direct_candidate_recall": len(direct & expected) / len(expected) if expected else None,
        "search_calls": run.queries,
        "model_calls": run.model_calls,
        "tokens": run.tokens,
        "input_tokens": run.input_tokens,
        "output_tokens": run.output_tokens,
        "reasoning_tokens": run.reasoning_tokens,
        "cached_input_tokens": run.cached_input_tokens,
        "elapsed_ms": run.elapsed_ms,
        "estimated_cost": cost,
        "cost_per_verified": cost / len(correct) if cost is not None and correct else None,
        "currency": rate["currency"] if cost is not None else None,
        "stop_reason": run.stop_reason,
    }


async def compare(settings, cases, live_model, rate):
    data = []
    for name, sample in cases.items():
        baseline = set()
        for policy in POLICIES:
            run = await run_policy(policy, settings, sample, live_model)
            if policy == "keyword":
                baseline = {
                    item.url for item in run.candidates.values() if item.outcome == "eligible"
                }
            data.append(
                {
                    "profile": name,
                    "policy": policy,
                    "provider": "synthetic_corpus",
                    "model": settings.openai_model if live_model else "simulated_or_rules",
                    "reasoning_effort": settings.openai_reasoning_effort if live_model else None,
                    "trace_id": str(run.id)
                    if live_model and settings.langsmith_tracing and run.model_calls
                    else None,
                    "metrics": metrics(
                        run, set(sample["eligible"]), baseline, rate, live_model=live_model
                    ),
                    "search_checkpoints": search_checkpoints(
                        run, set(sample["eligible"]), settings.search_max_queries
                    ),
                    "run": {**run.view(), "mode": "frozen_corpus"},
                }
            )
    return data


def main(argv=None):
    samples = json.loads(GOLD.read_text(encoding="utf-8"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=samples, action="append")
    parser.add_argument(
        "--live-model",
        action="store_true",
        help="Legacy paid flag blocked during the staged test protocol",
    )
    parser.add_argument("--prices", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--max-queries", type=int, choices=range(1, 13))
    parser.add_argument("--max-verifications", type=int, choices=range(1, 13))
    args = parser.parse_args(argv)
    if args.live_model:
        parser.error(
            "Paid comparison is paused. Use the independently approved app.paid_test stages."
        )
    settings = Settings()
    overrides = {
        key: value
        for key, value in {
            "search_max_queries": args.max_queries,
            "search_max_verifications": args.max_verifications,
        }.items()
        if value is not None
    }
    settings = settings.model_copy(update=overrides)
    rate = load_prices(args.prices).get(settings.openai_model) if args.prices else None
    cases = {name: samples[name] for name in (args.case or samples)}
    data = asyncio.run(compare(settings, cases, args.live_model, rate))
    lines = [
        "# Search comparison · frozen synthetic corpus",
        "",
        "| Profile | Policy | Verified | New vs A | Duplicate rate | Ineligible rate | Candidate recall | Verified recall | Precision | Searches | Model turns | Tokens | ms | Cost / verified | Stop |",
        "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
    ]
    columns = (
        "new_verified",
        "new_over_keyword",
        "duplicates_rate",
        "ineligible_rate",
        "candidate_recall",
        "verified_recall",
        "precision",
        "search_calls",
        "model_calls",
        "tokens",
        "elapsed_ms",
        "cost_per_verified",
        "stop_reason",
    )
    for row in data:
        values = [row["metrics"][key] for key in columns]
        lines.append(
            "| "
            + " | ".join(
                [
                    row["profile"],
                    row["policy"],
                    *(
                        "n/a"
                        if value is None
                        else str(round(value, 3) if isinstance(value, float) else value)
                        for value in values
                    ),
                ]
            )
            + " |"
        )
    report = "\n".join(lines) + "\n"
    if args.output:
        args.output.mkdir(parents=True, exist_ok=True)
        suffix = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%f")
        (args.output / f"search-{suffix}.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (args.output / f"search-{suffix}.md").write_text(report, encoding="utf-8")
    print(report)


if __name__ == "__main__":
    main()
