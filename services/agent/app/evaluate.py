import argparse
import json
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient

from app.config import SERVICE_ROOT, Settings
from app.main import create_app
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory

REVIEW_CASES = {
    "review_closed": ("phase2_01", "silence", "RECRUITMENT_CLOSED"),
    "review_missing_attachment": ("phase2_06", "hold", "UNVERIFIED_FACTS"),
    "review_preferred_degree": ("phase2_03", "recommend", "ELIGIBLE_OPPORTUNITY"),
    "review_graduation_alternative": ("phase2_04", "recommend", "ELIGIBLE_OPPORTUNITY"),
}


def checks_for(case: str, result: dict, index: int, expected: dict) -> tuple[dict, dict, list[str]]:
    job = result.get("verification") or {}
    personal = result.get("personalization") or {}
    names = {
        role["role_id"]: role["text"].lstrip("# ").strip().casefold()
        for role in job.get("roles", [])
    }
    by_id = {role["role_id"]: role["eligibility"] for role in personal.get("roles", [])}
    actual = {
        "action": result.get("decision", {}).get("action"),
        "reason_code": result.get("decision", {}).get("reason_code"),
        "eligibility": {names.get(key, key): status for key, status in by_id.items()},
        "deadline": job.get("deadline", {}).get("date"),
    }
    errors = []
    if result.get("error"):
        errors.append(result["error"]["code"])
    if "verification:semantic_recheck" in result.get("retries", []):
        errors.append("semantic_recheck")
    if any(
        call["status"] in {"blocked", "missing", "error", "limit"}
        for call in result.get("tool_log", [])
    ):
        errors.extend(
            f"{call['name']}:{call['status']}"
            for call in result["tool_log"]
            if call["status"] in {"blocked", "missing", "error", "limit"}
        )
    if case == "case_08" and index == 1:
        expected = expected | {"deadline": "2099-04-07"}
    if case in {"case_03", "review_preferred_degree"}:
        preferred = [
            claim["text"] for role in job.get("roles", []) for claim in role["preferred"]
        ] + [claim["text"] for claim in job.get("common_preferred", [])]
        if not any("석사" in text for text in preferred):
            errors.append("preferred_degree_missing")
    if case in {"case_04", "review_graduation_alternative"}:
        expected = expected | {"eligibility": {"연구": "ineligible", "플랫폼": "eligible"}}
        common = job.get("common_required", [])
        if not any("졸업" in claim["text"] and "또는" in claim["text"] for claim in common):
            errors.append("shared_graduation_alternative_missing")
    return expected, actual, errors


def evaluate(settings: Settings, cases: list[str], target: Path) -> bool:
    import shutil

    fixture = FixtureRepository()
    scenarios = fixture.read_scenarios()
    expected = json.loads(
        (SERVICE_ROOT / "tests/case_expectations.json").read_text(encoding="utf-8")
    )
    results = []
    for case in cases:
        with TemporaryDirectory() as directory:
            root = Path(directory)
            if case in REVIEW_CASES:
                job, action, reason = REVIEW_CASES[case]
                fixture_root = shutil.copytree(fixture.root, root / "fixtures")
                repository = FixtureRepository(fixture_root)
                events = [
                    next(events[0] for events in scenarios.values() if events[0].job_id == job)
                ]
                expectations = [{"action": action, "reason_code": reason}]
                if case == "review_closed":
                    with (fixture_root / "documents/phase2_01_jd.md").open(
                        "a", encoding="utf-8"
                    ) as out:
                        out.write("\n모집 상태: 모집 종료\n")
                if case == "review_missing_attachment":
                    (fixture_root / "documents/phase2_06_attachment.md").unlink()
            else:
                repository = fixture
                events = scenarios[case]
                expectations = [
                    {"action": action, "eligibility_counts": sorted(eligibility.values())}
                    for action, eligibility in zip(
                        expected[case]["actions"], expected[case]["eligibility"], strict=True
                    )
                ]
            with TestClient(
                create_app(
                    settings,
                    repository=repository,
                    history=RunHistory(root / "evaluation.sqlite3"),
                    fixture_evaluation=True,
                )
            ) as client:
                for index, (event, expectation) in enumerate(
                    zip(events, expectations, strict=True)
                ):
                    http = client.post("/agent/run", json=event.model_dump(mode="json"))
                    result = http.json()
                    expectation, actual, errors = checks_for(case, result, index, expectation)
                    actual["eligibility_counts"] = sorted(actual["eligibility"].values())
                    correct = all(actual.get(key) == value for key, value in expectation.items())
                    correct &= not any(error.endswith("_missing") for error in errors)
                    results.append(
                        {
                            "case": case,
                            "step": index + 1,
                            "model": settings.openai_model,
                            "expected": expectation,
                            "actual": actual,
                            "correct": correct,
                            "http_status": http.status_code,
                            "evidence_issues": errors,
                            "tool_calls": len(result.get("tool_calls", [])),
                            "token_usage": result.get("token_usage", {}),
                            "elapsed_ms": result.get("elapsed_ms"),
                            "langsmith_trace": {
                                "run_id": result.get("run_id"),
                                "project": settings.langsmith_project,
                            }
                            if settings.langsmith_tracing
                            else None,
                        }
                    )
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("x", encoding="utf-8") as report:
        json.dump(
            {"correct": sum(item["correct"] for item in results), "results": results},
            report,
            ensure_ascii=False,
            indent=2,
        )
    print(
        f"{sum(item['correct'] for item in results)}/{len(results)} expected outcomes matched. Report: {target}"
    )
    return all(item["correct"] for item in results)


def main() -> int:
    import sys

    if sys.argv[1:2] == ["compare"]:
        from app.benchmark import main as compare

        return compare(sys.argv[2:])
    parser = argparse.ArgumentParser(
        description="Evaluate the configured OpenAI model on local fixtures."
    )
    known = [*FixtureRepository().read_scenarios(), *REVIEW_CASES]
    parser.add_argument(
        "--case", action="append", choices=known, help="Repeat to select several cases."
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=SERVICE_ROOT
        / ".agent-state"
        / f"evaluation-{datetime.now(UTC):%Y%m%d-%H%M%S}.json",
    )
    args = parser.parse_args()
    settings = Settings()
    if not settings.openai_api_key or not settings.openai_model:
        print("Live evaluation skipped. Configure OPENAI_API_KEY and OPENAI_MODEL.")
        return 0
    if args.output.exists():
        parser.error("The output file already exists. Select a new path.")
    return 0 if evaluate(settings, args.case or known, args.output) else 1


if __name__ == "__main__":
    raise SystemExit(main())
