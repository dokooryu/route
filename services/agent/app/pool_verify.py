"""Capture one saved Broad Search candidate and assess it without re-searching."""

from __future__ import annotations

import argparse
import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from app.agents.evaluation import AgentManager
from app.config import SERVICE_ROOT, Settings
from app.paid_access import MAX_MODEL_TOKEN_USD, PaidAccess, active_paid_access
from app.repositories.history import RunHistory
from app.repositories.workspace import WorkspaceRepository
from app.schemas.event import AgentEvent
from app.schemas.job import SourceProvenance
from app.schemas.workspace import WORKSPACE_USER, ProfileInput
from app.search_budget import ModelBudget, active_budget

MAX_ESTIMATE_USD = 0.25
MAX_TOKENS = 60_000


def read_assessment(run_id: str, url: str) -> dict:
    if len(run_id) != 32 or any(char not in "0123456789abcdef" for char in run_id):
        raise ValueError("invalid_comparison_run_id")
    path = (
        SERVICE_ROOT
        / ".agent-state"
        / "broad-search-comparison"
        / run_id
        / "candidate_assessment.jsonl"
    )
    rows = [
        json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()
    ]
    row = next((item for item in rows if item.get("url") == url), None)
    if row is None:
        raise ValueError("saved_capture_candidate_mismatch")
    return row


async def execute(run_id: str, capture_path: Path, prior_spend_usd: float = 0.0) -> dict:
    if not 0 <= prior_spend_usd <= MAX_ESTIMATE_USD - MAX_TOKENS * MAX_MODEL_TOKEN_USD:
        raise ValueError("insufficient_remaining_budget")
    settings = Settings().model_copy(update={"langsmith_tracing": False})
    saved_result = json.loads(capture_path.read_text(encoding="utf-8"))
    row = read_assessment(run_id, saved_result["source_candidate_url"])
    output = SERVICE_ROOT / ".agent-state" / "candidate-pool-verification" / uuid4().hex
    output.mkdir(parents=True, exist_ok=False)
    audit_path = output / "audit.jsonl"
    diagnostics: list[dict] = []

    def audit(event: dict) -> None:
        with audit_path.open("a", encoding="utf-8", newline="\n") as stream:
            stream.write(json.dumps(event, ensure_ascii=False, default=str) + "\n")

    body = {
        "run_id": output.name,
        "source_comparison_run_id": run_id,
        "source_candidate_url": row["url"],
        "source_provider": row["provider"],
        "source_query": row["query"],
        "source_status": "not_evaluated_by_search_comparison",
        "started_at": datetime.now(UTC).isoformat(),
        "model": settings.openai_model,
        "reasoning_effort": settings.openai_reasoning_effort,
        "cost_limit_usd": MAX_ESTIMATE_USD,
        "search_api_calls": 0,
    }
    audit({"event": "capture_started", **body})
    try:
        saved_documents = saved_result.get("body_documents") or []
        if not saved_documents:
            raise ValueError("saved_capture_body_missing")
        from app.schemas.workspace import PostingInput

        captured_text = "\n\n".join(item["text"] for item in saved_documents)
        posting = PostingInput(
            source_url=row["url"],
            company=saved_result.get("company"),
            title=saved_result.get("title") or row.get("title") or "Collected posting",
            platform_summary=captured_text[:40_000],
        )
        final_url = saved_result.get("final_url") or row["url"]
        captured_body_characters = len(captured_text)
        # Keep this as an unverified platform/public-page summary. It must not
        # masquerade as the official JD reference accepted by DocumentLookup.
        posting.source_provenance = SourceProvenance(
            status="unverified",
            reason="이 단일 후보 재생에서는 기업 공식 채용 페이지와 발행처의 독립 연결을 확인하지 않았습니다.",
            basis=["candidate_pool_replay_capture_only"],
            requested_url=row["url"],
            final_url=final_url,
            redirects=[],
            publisher_name=None,
            publisher_url=None,
            links=[],
        )
        captured = {
            **body,
            "status": "captured",
            "capture_status": "reused_saved_capture",
            "requested_url": row["url"],
            "final_url": final_url,
            "retrieved_at": saved_result.get("retrieved_at"),
            "redirects": saved_result.get("redirects", []),
            "publisher_identity": saved_result.get("publisher_identity"),
            "related_links": saved_result.get("related_links", []),
            "company": posting.company,
            "title": posting.title,
            "body_characters": captured_body_characters,
            "body_documents": saved_documents,
            "official_source_status": "unverified",
        }
        (output / "capture.json").write_text(
            json.dumps(captured, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

        fixture_profile = json.loads(
            (SERVICE_ROOT / "fixtures" / "profiles" / "phase2_bachelor.json").read_text(
                encoding="utf-8"
            )
        )
        profile = ProfileInput(
            user_id=WORKSPACE_USER,
            **{key: value for key, value in fixture_profile.items() if key != "user_id"},
        )
        history = RunHistory(output / "assessment.sqlite3", scope="candidate-pool-replay")
        repository = WorkspaceRepository(SERVICE_ROOT / "fixtures", history)
        repository.write_profile(profile)
        (saved,) = repository.save_postings([posting])

        def save_diagnostic(detail: dict) -> None:
            diagnostics.append(detail)
            (output / "diagnostics.json").write_text(
                json.dumps(diagnostics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )

        manager = AgentManager(settings, repository, history, diagnostic_sink=save_diagnostic)

        def access_write(event: dict) -> None:
            audit({"event": "paid_access", **event})

        manager_access = PaidAccess("web", access_write)
        token = active_paid_access.set(manager_access)
        budget = active_budget.set(ModelBudget(12, MAX_TOKENS))
        try:
            response = await manager.run(
                AgentEvent(
                    event_type="job_discovered",
                    job_id=saved.job_id,
                    revision=saved.revision,
                    user_id=WORKSPACE_USER,
                )
            )
        finally:
            active_budget.reset(budget)
            active_paid_access.reset(token)

        cost = manager_access.estimated_cost()
        result = {
            **captured,
            "status": "assessed" if response.status == "succeeded" else "assessment_failed",
            "job_id": saved.job_id,
            "revision": saved.revision,
            "response": response.model_dump(mode="json"),
            "diagnostics": diagnostics,
            "model_calls": manager_access.model_calls,
            "search_api_calls": manager_access.search_calls,
            "usage": manager_access.openai_usage,
            "estimated_cost_usd": cost,
            "prior_spend_usd": prior_spend_usd,
            "task_total_estimate_usd": prior_spend_usd + cost if cost is not None else None,
            "execution_error": manager_access.failed
            or (response.error.code if response.error else None),
        }
        (output / "result.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        audit(
            {
                "event": "assessment_finished",
                "status": result["status"],
                "model_calls": result["model_calls"],
                "estimated_cost_usd": result["estimated_cost_usd"],
                "execution_error": result["execution_error"],
            }
        )
        return {
            key: result[key]
            for key in (
                "run_id",
                "status",
                "capture_status",
                "requested_url",
                "final_url",
                "body_characters",
                "official_source_status",
                "model_calls",
                "search_api_calls",
                "estimated_cost_usd",
                "execution_error",
                "response",
            )
        }
    except Exception as exc:
        failure = {
            **body,
            "status": "execution_failed",
            "error_type": type(exc).__name__,
            "error": str(exc)[:500],
        }
        (output / "result.json").write_text(
            json.dumps(failure, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        audit({"event": "execution_failed", **failure})
        return failure


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--comparison-run", required=True)
    parser.add_argument("--capture", required=True, type=Path)
    parser.add_argument("--prior-spend-usd", type=float, default=0.0)
    args = parser.parse_args()
    print(
        json.dumps(
            asyncio.run(execute(args.comparison_run, args.capture, args.prior_spend_usd)),
            ensure_ascii=False,
            default=str,
        )
    )


if __name__ == "__main__":
    main()
