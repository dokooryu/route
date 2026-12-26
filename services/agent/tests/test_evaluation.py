import asyncio
import json
import shutil
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from scripted_model import install_model

from app.agents.evaluation import AgentManager
from app.config import Settings
from app.main import create_app as build_app
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.job import SourceProvenance

REPOSITORY = FixtureRepository()
SCENARIOS = REPOSITORY.read_scenarios()
EXPECTED = json.loads(
    Path(__file__).with_name("case_expectations.json").read_text(encoding="utf-8")
)


def create_app(*args, **kwargs):
    return build_app(*args, fixture_evaluation=True, **kwargs)


def settings(**overrides):
    return Settings(_env_file=None, langsmith_tracing=False, **overrides)


def app_for(monkeypatch, *, path=None, fault=None, repository=None, **overrides):
    return create_app(
        settings(**overrides),
        repository=repository,
        history=RunHistory(path),
        model_factory=install_model(monkeypatch, fault=fault),
    )


def post(client, case, index=0):
    event = SCENARIOS[case][index]
    response = client.post("/agent/run", json=event.model_dump(mode="json"))
    assert response.status_code == 200, response.text
    return response.json()


def eligibility(result):
    return {
        role["role_id"]: role["eligibility"]
        for role in (result["personalization"] or {}).get("roles", [])
    }


@pytest.mark.parametrize("case", sorted(EXPECTED))
def test_scripted_graph(case, monkeypatch, tmp_path):
    path = tmp_path / "runs.json"
    app = app_for(monkeypatch, path=path)
    with TestClient(app) as client:
        results = [post(client, case, index) for index in range(len(SCENARIOS[case]))]
        scenario_list = client.get("/fixtures/scenarios")
        assert scenario_list.status_code == 200
        assert set(scenario_list.json()) == EXPECTED.keys()

    expected = EXPECTED[case]
    assert [result["decision"]["action"] for result in results] == expected["actions"]
    assert [eligibility(result) for result in results] == expected["eligibility"]
    actual_reads = [
        name
        for result in results
        for name in result["tool_calls"]
        if name
        in {"read_role_document", "read_attachment", "read_previous_version", "read_amendment"}
    ]
    assert actual_reads == expected["extra_reads"]
    for result in results:
        assert result["decision"]["requires_approval"] == (
            result["decision"]["action"] in {"recommend", "update"}
        )
        assert result["elapsed_ms"] >= 0
        assert result["error"] is None
        if result["decision"]["reason_code"] != "DUPLICATE_EVENT":
            assert result["token_usage"]
    if case == "case_02":
        assert results[0]["decision"]["reason_code"] == "INELIGIBLE"
        assert results[0]["personalization"]["roles"][0]["capability_fit"]["rating"] == "high"
    if case == "case_03":
        preferred = results[0]["verification"]["roles"][0]["preferred"]
        assert preferred[0]["requirement_id"] == "masters_bonus"
    if case == "case_05":
        assert results[0]["verification"]["conflicts"][0]["resolution"]["text"] == "필수: 석사 이상"
    if case == "case_06":
        read_sources = {source["document_id"] for source in results[0]["sources"]}
        assert read_sources == {"phase2_06_jd", "phase2_06_attachment", "platform_summary"}
    if case == "case_07":
        assert results[1]["decision"]["reason_code"] == "DUPLICATE_EVENT"
        assert results[1]["tool_calls"] == []
    if case == "case_08":
        assert results[1]["previous_run_id"] == results[0]["run_id"]
        assert results[1]["verification"]["deadline"]["date"] == "2099-04-07"
        assert "read_previous_decision" in results[1]["tool_calls"]
    if case == "case_09":
        assert any(call["status"] == "missing" for call in results[0]["tool_log"])
        assert results[0]["personalization"] is None
        assert results[0]["verification"]["deadline"]["date"] is None
    if case == "case_10":
        assert results[1]["verification_reused"]
        assert "read_official_jd" not in results[1]["tool_calls"]
        assert results[1]["sources"] == results[0]["sources"]
    new_app = create_app(settings(), history=RunHistory(path))
    with TestClient(new_app) as client:
        for result in results:
            reloaded = client.get("/agent/runs/" + result["run_id"])
            assert reloaded.status_code == 200
            assert reloaded.json() == result
    assert b"offline-placeholder" not in path.with_suffix(".sqlite3").read_bytes()


def test_unconfirmed_source_preserves_analysis_but_server_forces_hold(monkeypatch):
    class UnconfirmedRepository(FixtureRepository):
        def read_job_candidate(self, job_id, revision=None):
            job = super().read_job_candidate(job_id, revision)
            return job.model_copy(
                update={
                    "source_provenance": SourceProvenance(
                        status="unverified",
                        reason="기업과 발행처의 연결 근거를 찾지 못했습니다.",
                        requested_url="https://jobs.example.test/phase2_01",
                        final_url="https://jobs.example.test/phase2_01",
                    )
                }
            )

    manager = AgentManager(
        settings(openai_api_key="offline-test", openai_model="gpt-6-luna"),
        UnconfirmedRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch),
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.source_status == "unverified"
    assert result.verification is not None
    assert result.personalization is not None
    assert result.decision.action == "hold"
    assert result.decision.reason_code == "SOURCE_UNCONFIRMED"
    assert result.decision.requires_approval is False


def test_uncertain_valid_verification_runs_personal_but_final_action_stays_held(monkeypatch):
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault="uncertain_with_roles"),
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.verification.status == "uncertain"
    assert result.verification.roles
    assert result.personalization is not None
    assert any(
        call.name == "task:personal" and call.status == "success" for call in result.tool_log
    )
    assert result.decision.action == "hold"
    assert result.decision.reason_code == "UNVERIFIED_FACTS"
    assert result.decision.requires_approval is False


def test_uncertain_verification_keeps_unknown_eligibility_and_holds_action(monkeypatch):
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault="uncertain_with_unknown_qualification"),
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.personalization is not None
    assert result.personalization.roles[0].eligibility == "unknown"
    assert result.decision.action == "hold"
    assert result.decision.reason_code == "UNVERIFIED_FACTS"
    assert result.decision.requires_approval is False


def test_verification_evidence_failure_blocks_personal(monkeypatch):
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault="forged_evidence"),
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.verification is None
    assert result.personalization is None
    assert result.decision.action == "hold"
    assert result.decision.reason_code == "UNVERIFIED_FACTS"
    assert not any(
        call.name == "task:personal" and call.status == "success" for call in result.tool_log
    )


def test_personal_structured_output_failure_has_stage_diagnostic(monkeypatch):
    diagnostics = []
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault="invalid_personal_output"),
        diagnostic_sink=diagnostics.append,
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.error is not None
    detail = next(
        item
        for item in diagnostics
        if item.get("kind") == "structured_output_validation"
        and item.get("stage") == "personal"
        and item.get("tool_name") == "PersonalizationResult"
    )
    assert any(error["loc"] == ["roles"] for error in detail["validation_errors"])


def test_verification_structured_output_failure_blocks_personal(monkeypatch):
    diagnostics = []
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault="invalid_verification_output"),
        diagnostic_sink=diagnostics.append,
    )

    result = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert result.personalization is None
    assert not any(
        call.name == "task:personal" and call.status == "success" for call in result.tool_log
    )
    assert any(
        item.get("kind") == "structured_output_validation" and item.get("stage") == "verification"
        for item in diagnostics
    )


def test_same_jd_reuses_verification_and_changes_eligibility_by_profile(monkeypatch, tmp_path):
    fixture_root = shutil.copytree(REPOSITORY.root, tmp_path / "fixtures")
    profile_root = fixture_root / "profiles"
    profiles = {
        "session_c_bachelor": {
            "user_id": "session_c_bachelor",
            "education": "학사 졸업 예정",
            "expected_graduation": "2027-02",
            "major": "컴퓨터공학",
            "skills": ["Python", "RAG"],
            "experience": ["RAG 응용 프로젝트"],
            "preferred_roles": ["Applied AI", "AI 플랫폼"],
            "preferred_work_conditions": ["수도권"],
            "preferred_employment_types": ["신입 정규직", "인턴"],
            "career_goals": ["AI 응용 제품 개발"],
        },
        "session_c_master": {
            "user_id": "session_c_master",
            "education": "석사 졸업",
            "major": "인공지능",
            "skills": ["Python", "ML"],
            "experience": ["AI 연구 프로젝트"],
            "preferred_roles": ["AI 연구"],
            "career_goals": ["AI 연구"],
        },
        "session_c_backend": {
            "user_id": "session_c_backend",
            "education": "학사 졸업",
            "major": "컴퓨터공학",
            "skills": ["Python", "Backend"],
            "experience": ["백엔드 개발 3년"],
            "preferred_roles": ["Backend"],
            "career_goals": ["백엔드 개발"],
        },
    }
    for profile_id, profile in profiles.items():
        (profile_root / f"{profile_id}.json").write_text(
            json.dumps(profile, ensure_ascii=False), encoding="utf-8"
        )
    repository = FixtureRepository(fixture_root)
    app = create_app(
        settings(),
        repository=repository,
        history=RunHistory(tmp_path / "same-jd.sqlite3"),
        model_factory=install_model(monkeypatch),
    )
    job = repository.read_job_candidate("phase2_10")
    results = []
    with TestClient(app) as client:
        for profile_id in profiles:
            event = {
                "event_type": "job_discovered",
                "job_id": job.job_id,
                "user_id": profile_id,
            }
            response = client.post("/agent/run", json=event)
            assert response.status_code == 200, response.text
            results.append(response.json())

    verifications = [result["verification"] for result in results]
    assert verifications[0] == verifications[1] == verifications[2]
    assert [result["verification_reused"] for result in results] == [False, True, True]
    eligibility_by_profile = [
        result["personalization"]["roles"][0]["eligibility"] for result in results
    ]
    assert eligibility_by_profile == ["ineligible", "eligible", "ineligible"]


@pytest.mark.parametrize(
    ("fault", "reason"),
    [
        ("skip_delegation", "UNVERIFIED_FACTS"),
        ("forged_evidence", "UNVERIFIED_FACTS"),
        ("invented_deadline", "UNVERIFIED_FACTS"),
        ("invalid_proposal", "UNCONFIRMED_PROPOSAL"),
        ("omit_qualification", "MISSING_PERSONALIZATION"),
        ("invalid_profile_reference", "MISSING_PERSONALIZATION"),
        ("unknown_qualification", "UNKNOWN_ELIGIBILITY"),
    ],
)
def test_gate_rejects_unsubstantiated_actions(fault, reason, monkeypatch):
    with TestClient(app_for(monkeypatch, fault=fault)) as client:
        response = post(client, "case_01")
    assert response["decision"]["reason_code"] == reason
    assert response["decision"]["requires_approval"] is False
    if fault == "forged_evidence":
        assert response["verification"] is None
        assert response["personalization"] is None


def test_repeated_lookup_and_budget(monkeypatch):
    with TestClient(app_for(monkeypatch, fault="repeat_lookup")) as client:
        result = post(client, "case_06")
        assert result["decision"]["action"] == "recommend"
        assert [
            call["status"] for call in result["tool_log"] if call["name"] == "read_attachment"
        ] == [
            "success",
            "duplicate",
        ]
    with TestClient(app_for(monkeypatch, agent_document_lookups=1)) as client:
        result = post(client, "case_06")
        assert result["decision"]["action"] == "hold"
        assert any(call["status"] == "limit" for call in result["tool_log"])


def test_update_without_registered_calendar_is_held(monkeypatch):
    with TestClient(app_for(monkeypatch, fault="skip_history")) as client:
        assert post(client, "case_08")["decision"]["action"] == "recommend"
        assert post(client, "case_08", 1)["decision"]["reason_code"] == "UNCONFIRMED_PROPOSAL"


@pytest.mark.parametrize(
    ("fault", "condition", "reason", "expected_eligibility"),
    [
        ("missing_requirements", "상세 기준은 추후 안내합니다.", "UNKNOWN_ELIGIBILITY", "unknown"),
        ("missing_requirements", "필수: 학사 이상", "UNVERIFIED_FACTS", None),
        ("partial_unrestricted", "학력 무관", "UNVERIFIED_FACTS", None),
        ("explicit_unrestricted", "지원 자격 제한 없음", "ELIGIBLE_OPPORTUNITY", "eligible"),
    ],
)
def test_empty_requirements_need_explicit_evidence(
    monkeypatch, tmp_path, fault, condition, reason, expected_eligibility
):
    shutil.copytree(REPOSITORY.root, tmp_path / "fixtures")
    repository = FixtureRepository(tmp_path / "fixtures")
    (repository.root / "documents/phase2_08_jd.md").write_text(
        f"# API 개발\n{condition}\n마감: 2099-03-31 18:00 KST\n", encoding="utf-8"
    )
    with TestClient(app_for(monkeypatch, fault=fault, repository=repository)) as client:
        result = post(client, "case_08")
    assert result["decision"]["reason_code"] == reason
    assert eligibility(result).get("api") == expected_eligibility
    assert result["decision"]["requires_approval"] == (expected_eligibility == "eligible")


def test_event_id_conflict_and_restart(monkeypatch, tmp_path):
    path = tmp_path / "runs.json"
    event = SCENARIOS["case_01"][0].model_dump(mode="json") | {"event_id": str(uuid4())}
    with TestClient(app_for(monkeypatch, path=path)) as client:
        first = client.post("/agent/run", json=event)
        assert first.status_code == 200, first.text
    with TestClient(create_app(settings(), history=RunHistory(path))) as client:
        duplicate = client.post("/agent/run", json=event)
        assert duplicate.status_code == 200
        assert duplicate.json()["tool_calls"] == []
        assert duplicate.json()["previous_run_id"] == first.json()["run_id"]
        assert duplicate.json()["decision"]["reason_code"] == "DUPLICATE_EVENT"
        other = client.post("/agent/run", json=event | {"job_id": "phase2_02"})
        assert other.status_code == 409


def test_profile_update_reuses_facts_after_profile_change(monkeypatch, tmp_path):
    shutil.copytree(REPOSITORY.root, tmp_path / "fixtures")
    repository = FixtureRepository(tmp_path / "fixtures")
    event = SCENARIOS["case_10"][0].model_dump(mode="json")
    app = create_app(
        settings(),
        repository=repository,
        history=RunHistory(None),
        model_factory=install_model(monkeypatch),
    )
    with TestClient(app) as client:
        assert post(client, "case_10")["decision"]["action"] == "silence"
        profile_file = repository.root / "profiles/phase2_bachelor.json"
        profile = json.loads(profile_file.read_text(encoding="utf-8"))
        profile["education"] = "석사 졸업"
        profile_file.write_text(json.dumps(profile, ensure_ascii=False), encoding="utf-8")
        result = client.post("/agent/run", json=event | {"event_type": "profile_updated"}).json()
        assert result["verification_reused"]
        assert result["decision"]["action"] == "recommend"
        assert eligibility(result) == {"ai": "eligible"}


def test_source_change_invalidates_cached_verification(monkeypatch, tmp_path):
    shutil.copytree(REPOSITORY.root, tmp_path / "fixtures")
    repository = FixtureRepository(tmp_path / "fixtures")
    app = create_app(
        settings(),
        repository=repository,
        history=RunHistory(None),
        model_factory=install_model(monkeypatch),
    )
    with TestClient(app) as client:
        original = post(client, "case_10")
        source = repository.root / "documents/phase2_10_jd.md"
        with source.open("a", encoding="utf-8") as content:
            content.write("공고의 추가 설명입니다.\n")
        another_user = post(client, "case_10", 1)
    assert original["decision"]["action"] == "silence"
    assert another_user["decision"]["action"] == "recommend"
    assert another_user["verification_reused"] is False
    assert "read_official_jd" in another_user["tool_calls"]


def test_execution_timeout_is_recorded(monkeypatch, tmp_path):
    async def slow_assessment(self, run):
        await asyncio.sleep(2)
        pytest.fail("The deadline should have cancelled this execution.")

    monkeypatch.setattr(AgentManager, "assess", slow_assessment)
    with TestClient(
        app_for(monkeypatch, path=tmp_path / "runs.json", agent_timeout_seconds=0.05)
    ) as client:
        result = client.post("/agent/run", json=SCENARIOS["case_01"][0].model_dump(mode="json"))
        assert result.status_code == 504
        data = result.json()
        assert data["decision"]["action"] == "hold"
        assert data["error"]["code"] == "AGENT_TIMEOUT"
        recorded = client.get("/agent/runs/" + data["run_id"])
        assert recorded.json() == data


def test_keyless_and_invalid_request():
    app = create_app(settings(openai_api_key=None, openai_model=None), history=RunHistory(None))
    with TestClient(app) as client:
        keyless = client.post("/agent/run", json=SCENARIOS["case_01"][0].model_dump(mode="json"))
        assert keyless.status_code == 503
        assert keyless.json()["error"]["code"] == "CONFIGURATION_ERROR"
        assert keyless.json()["decision"]["action"] == "hold"
        assert client.post("/agent/run", json={"event_type": "unsupported"}).status_code == 422
        assert client.get("/agent/runs/" + str(uuid4())).status_code == 404


@pytest.mark.parametrize(
    ("fault", "action"), [("semantic_repair", "recommend"), ("semantic_unresolved", "hold")]
)
def test_semantic_recheck_is_targeted_and_bounded(fault, action, monkeypatch):
    manager = AgentManager(
        settings(),
        FixtureRepository(),
        RunHistory(None),
        model_factory=install_model(monkeypatch, fault=fault),
    )

    response = asyncio.run(manager.run(SCENARIOS["case_01"][0]))

    assert response.decision.action == action
    assert response.tool_calls.count("read_official_jd") == 1
    assert response.retries.count("verification:semantic_recheck") == 1


@pytest.mark.live
@pytest.mark.parametrize("case", sorted(EXPECTED))
def test_phase2_live(case):
    runtime = Settings()
    if not runtime.openai_api_key or not runtime.openai_model:
        pytest.skip("OpenAI configuration is required for live evaluation.")
    with TestClient(create_app(runtime, history=RunHistory(None))) as client:
        results = [post(client, case, index) for index in range(len(SCENARIOS[case]))]
    assert [result["decision"]["action"] for result in results] == EXPECTED[case]["actions"]
    assert [sorted(eligibility(result).values()) for result in results] == [
        sorted(roles.values()) for roles in EXPECTED[case]["eligibility"]
    ]
