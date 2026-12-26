"""Run the Session C saved public-JD pilot through the regular ROUTE agent path."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any

from app.agents.evaluation import AgentManager
from app.config import SERVICE_ROOT, Settings
from app.repositories.history import RunHistory
from app.repositories.workspace import WorkspaceRepository
from app.schemas.event import AgentEvent
from app.schemas.job import SourceProvenance, UserProfile
from app.schemas.workspace import (
    WORKSPACE_USER,
    PostingInput,
    ProfileInput,
    WorkspaceDocument,
)

EXTRACT_PATH = (
    SERVICE_ROOT
    / ".agent-state"
    / "collector-iteration-52d12c4000bf4d0f9324febcf19bf3ee"
    / "extract-probe.json"
)
PROFILE_ARTIFACT = (
    SERVICE_ROOT
    / ".agent-state"
    / "collector-session-a92645c55b764d07b342717bdf2dc146"
    / "saved-profile.json"
)
PROFILE_DATABASE = PROFILE_ARTIFACT.parent / "runs.sqlite3"
PUBLIC_INPUTS = SERVICE_ROOT / "evaluation" / "public_inputs.json"
PUBLIC_EXPECTED = SERVICE_ROOT / "evaluation" / "public_expected.json"


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _source_provenance(
    *, company: str, url: str, publisher_url: str, basis: str, reason: str
) -> SourceProvenance:
    return SourceProvenance(
        status="confirmed",
        reason=reason,
        basis=[basis],
        requested_url=url,
        final_url=url,
        publisher_name=company,
        publisher_url=publisher_url,
        company_match=True,
        role_match=True,
    )


def _captured_texts() -> dict[str, str]:
    data = _read_json(EXTRACT_PATH)
    return {row["url"]: row["raw_content"] for row in data["result"]["results"]}


def _postings() -> tuple[list[PostingInput], dict[str, dict]]:
    inputs = {item["case"]: item for item in _read_json(PUBLIC_INPUTS)}
    captured = _captured_texts()
    daangn = inputs["real_05"]
    toss = inputs["real_01"]
    daangn_url = daangn["documents"][0]["url"]
    daangn_text = captured[daangn_url]
    hyundai_url = "https://career.hyundai-autoever.com/ko/o/210269"
    hyundai_title = "[Tech] AI Engineer - AI Agent 엔지니어"
    hyundai_text = captured[hyundai_url]
    toss_document = toss["documents"][0]
    toss_text = "\n".join(toss_document["excerpts"])

    daangn_source = _source_provenance(
        company=daangn["company"],
        url=daangn_url,
        publisher_url="https://careers.daangn.com/",
        basis="saved_official_publisher_proof",
        reason="저장된 공고 페이지와 당근 공식 채용 호스트 증거를 사용했습니다.",
    )
    hyundai_source = _source_provenance(
        company="현대오토에버",
        url=hyundai_url,
        publisher_url="https://career.hyundai-autoever.com/",
        basis="saved_official_source_confirmation",
        reason="저장된 수집 보고서에서 기업 공식 공고로 확인된 원문을 사용했습니다.",
    )
    toss_source = _source_provenance(
        company=toss["company"],
        url=toss_document["url"],
        publisher_url="https://toss.im/",
        basis="public_corpus_employer_source",
        reason="수작업 평가 corpus가 기업 발행 공고로 분류한 공식 URL을 사용했습니다.",
    )
    postings = [
        PostingInput(
            source_url=daangn_url,
            company=daangn["company"],
            title=daangn["title"],
            documents=[
                WorkspaceDocument(
                    kind="official_jd",
                    origin="public_page",
                    url=daangn_url,
                    title=daangn["title"],
                    text=daangn_text,
                )
            ],
            source_provenance=daangn_source,
        ),
        PostingInput(
            source_url=hyundai_url,
            company="현대오토에버",
            title=hyundai_title,
            documents=[
                WorkspaceDocument(
                    kind="official_jd",
                    origin="public_page",
                    url=hyundai_url,
                    title=hyundai_title,
                    text=hyundai_text,
                )
            ],
            source_provenance=hyundai_source,
        ),
        PostingInput(
            source_url=toss_document["url"],
            company=toss["company"],
            title=toss["title"],
            documents=[
                WorkspaceDocument(
                    kind="official_jd",
                    origin="public_excerpt",
                    url=toss_document["url"],
                    title=toss_document["title"],
                    text=toss_text,
                )
            ],
            source_provenance=toss_source,
        ),
    ]
    metadata = {
        "real_05": {
            "case": "real_05",
            "completeness": "full saved capture",
            "observed_on": daangn["observed_on"],
            "material_characters": len(daangn_text),
            "gold": _read_json(PUBLIC_EXPECTED)["real_05"],
            "gold_scope": "Existing labels were written from excerpts; compare only claims supported by those excerpts.",
        },
        "hyundai_autoever_ai_agent": {
            "case": "hyundai_autoever_ai_agent",
            "completeness": "full saved capture",
            "observed_on": "2026-12-22 saved collector evidence",
            "material_characters": len(hyundai_text),
            "gold": None,
            "gold_scope": "No independent hand-labelled row exists in the 21-case corpus.",
        },
        "real_01": {
            "case": "real_01",
            "completeness": "single excerpt only",
            "observed_on": toss["observed_on"],
            "material_characters": len(toss_text),
            "gold": _read_json(PUBLIC_EXPECTED)["real_01"],
            "gold_scope": "Full posting and deadline were not saved; missing values remain unscored.",
        },
    }
    return postings, metadata


def _profile_fingerprint(profile: UserProfile) -> str:
    payload = profile.model_dump_json(exclude={"user_id"})
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _load_saved_profile() -> tuple[ProfileInput, dict]:
    with sqlite3.connect(PROFILE_DATABASE.resolve().as_uri() + "?mode=ro", uri=True) as db:
        row = db.execute(
            "SELECT payload FROM workspace_profiles ORDER BY rowid DESC LIMIT 1"
        ).fetchone()
    if row is None:
        raise ValueError("saved_profile_missing")
    stored = ProfileInput.model_validate_json(row[0])
    artifact = ProfileInput.model_validate(_read_json(PROFILE_ARTIFACT))
    if stored.model_dump() != artifact.model_dump():
        raise ValueError("saved_profile_artifact_database_mismatch")
    return stored, {
        "source_database": str(PROFILE_DATABASE.relative_to(SERVICE_ROOT)),
        "source_artifact_matches_database": True,
        "profile_sha256": _profile_fingerprint(stored),
        "field_presence": {
            key: value is not None and value != []
            for key, value in stored.model_dump(exclude={"user_id"}).items()
        },
        "raw_profile_persisted_in_report": False,
    }


def _comparison_profiles() -> dict[str, UserProfile]:
    return {
        "profile_b_master": UserProfile(
            user_id="profile_b_master",
            education="석사 졸업",
            major="인공지능",
            experience=["AI 연구 프로젝트"],
            skills=["Python", "LLM", "RAG"],
            preferred_roles=["AI 연구", "LLM 응용"],
            preferred_career_levels=["신입"],
            preferred_employment_types=["정규직"],
            preferred_regions=["수도권"],
        ),
        "profile_c_backend": UserProfile(
            user_id="profile_c_backend",
            education="학사 졸업",
            major="컴퓨터공학",
            experience=["백엔드 개발 경력 3년"],
            skills=["Python", "Backend"],
            preferred_roles=["Backend", "서버 개발"],
            preferred_career_levels=["경력직"],
            preferred_employment_types=["정규직"],
            preferred_regions=["수도권"],
        ),
    }


async def run_public_job_evaluation(settings: Settings, directory: Path, access) -> dict:
    postings, metadata = _postings()
    actual_profile, profile_source = _load_saved_profile()
    history = RunHistory(directory / "assessments.sqlite3", scope="public-jd-evaluation")

    class EvaluationRepository(WorkspaceRepository):
        comparison_profiles: dict[str, UserProfile] = {}

        def read_user_profile(self, user_id: str) -> UserProfile:
            if user_id in self.comparison_profiles:
                return self.comparison_profiles[user_id]
            return super().read_user_profile(user_id)

    repository = EvaluationRepository(SERVICE_ROOT / "fixtures", history)
    repository.write_profile(actual_profile)
    saved = repository.save_postings(postings)
    jobs = {posting.company: item.job_id for posting, item in zip(postings, saved, strict=True)}
    case_jobs = {
        "real_05": jobs["당근"],
        "hyundai_autoever_ai_agent": jobs["현대오토에버"],
        "real_01": jobs["토스"],
    }
    repository.comparison_profiles = _comparison_profiles()
    diagnostic_rows: list[dict] = []
    manager = AgentManager(settings, repository, history, diagnostic_sink=diagnostic_rows.append)
    event_specs = [
        ("real_05", WORKSPACE_USER, "A_actual_saved_profile"),
        ("hyundai_autoever_ai_agent", WORKSPACE_USER, "A_actual_saved_profile"),
        ("real_01", WORKSPACE_USER, "A_actual_saved_profile"),
        ("real_05", "profile_b_master", "B_synthetic_master_ai_research"),
        ("real_05", "profile_c_backend", "C_synthetic_backend_3_years"),
    ]
    rows = []
    for case, user_id, profile_label in event_specs:
        before_calls = access.model_calls
        response = await manager.run(
            AgentEvent(
                event_type="job_discovered",
                job_id=case_jobs[case],
                user_id=user_id,
            )
        )
        after_calls = access.model_calls
        response_data = response.model_dump(mode="json")
        personal_trace = [
            item
            for item in diagnostic_rows
            if item.get("kind") == "personal_profile_input"
            and item.get("assessment_id") == str(response.run_id)
        ]
        personal_stage = next(
            (call for call in response.tool_log if call.name == "task:personal"), None
        )
        rows.append(
            {
                "case": case,
                "profile": profile_label,
                "job_id": case_jobs[case],
                "status": response.status,
                "verification_reused": response.verification_reused,
                "personal_stage_attempted": personal_stage is not None,
                "personal_called": bool(personal_stage and personal_stage.status == "success"),
                "personal_skip_reason": (
                    None
                    if personal_stage and personal_stage.status == "success"
                    else (
                        f"personal_stage_{personal_stage.status}"
                        if personal_stage
                        else (
                            "assessment_failed_before_personal"
                            if response.error
                            else "no_verified_role_or_provisional_role"
                        )
                    )
                ),
                "model_calls": after_calls - before_calls,
                "profile_input_trace": personal_trace,
                "response": response_data,
            }
        )
    return {
        "status": "completed",
        "source_kind": "saved_public_material",
        "profile_source": profile_source,
        "cases": metadata,
        "assessment_events": rows,
        "diagnostics": diagnostic_rows,
        "verification_cache_check": {
            "same_job_events": [row["case"] for row in rows if row["case"] == "real_05"],
            "reused": [row["verification_reused"] for row in rows if row["case"] == "real_05"],
        },
        "input_job_character_hashes": {
            item.job_id: hashlib.sha256(
                repository.read_original_jd(
                    repository.read_job_candidate(item.job_id).document_id
                ).content.encode("utf-8")
            ).hexdigest()
            for item in saved
        },
        "assessment_history": str((directory / "assessments.sqlite3").name),
    }
