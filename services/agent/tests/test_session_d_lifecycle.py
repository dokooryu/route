"""Focused offline follow-up for hold recovery and continuous posting lifecycle."""

import asyncio
import copy
import json
import shutil
from pathlib import Path
from uuid import UUID, uuid4

import scripted_model

from app.agents.evaluation import AgentManager
from app.config import Settings
from app.repositories.approval import ApprovalStore
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.event import AgentEvent
from app.schemas.job import SourceProvenance


def test_followup_continuous_lifecycle(monkeypatch, tmp_path):
    fixtures = shutil.copytree(FixtureRepository().root, tmp_path / "fixtures")

    class MutablePublisherRepository(FixtureRepository):
        confirmed = False

        def read_job_candidate(self, job_id, revision=None):
            job = super().read_job_candidate(job_id, revision)
            job_url = job.source_url
            return job.model_copy(
                update={
                    "source_provenance": SourceProvenance(
                        status="confirmed" if self.confirmed else "unverified",
                        reason="테스트 출처 상태 변경",
                        basis=["structured_publisher_identity"] if self.confirmed else [],
                        requested_url=job_url,
                        final_url=job_url,
                        publisher_name=job.company,
                        publisher_url="https://jobs.example.test/careers",
                        company_match=self.confirmed,
                    )
                }
            )

    repository = MutablePublisherRepository(fixtures)
    history = RunHistory(tmp_path / "lifecycle.sqlite3", "session-d-followup")
    settings = Settings(
        _env_file=None,
        openai_api_key="offline-placeholder",
        openai_model="offline-test-model",
        langsmith_tracing=False,
        agent_state_path=tmp_path / "lifecycle.sqlite3",
    )
    approvals = ApprovalStore(history, repository, settings.openai_model)
    manager = AgentManager(
        settings,
        repository,
        history,
        model_factory=scripted_model.install_model(monkeypatch),
        record_run=approvals.append,
        read_action_history=approvals.action_history,
    )

    condition_mode = None
    original_verify = scripted_model.verify

    def verify_with_condition(messages, *, fault=None):
        name, args = original_verify(messages, fault=fault)
        if name != "VerificationResult" or condition_mode is None:
            return name, args
        args = copy.deepcopy(args)
        document_id = args["roles"][0]["required"][0]["evidence"][0]["document_id"]
        if condition_mode == "masters_required":
            args["roles"][0]["required"] = [
                scripted_model.requirement(document_id, "필수: 석사 이상", "masters")
            ]
        elif condition_mode == "experience_optional_entry":
            args["roles"][0]["required"] = [
                scripted_model.requirement(
                    document_id,
                    "필수: Python 기반 서비스 개발 경험",
                    "python",
                    "experience",
                )
            ]
        elif condition_mode == "preferred_changed":
            args["roles"][0]["preferred"] = [
                scripted_model.requirement(
                    document_id,
                    "우대: 분산 시스템 경험",
                    "distributed",
                    "experience",
                )
            ]
        elif condition_mode == "closed":
            args["deadline"].update(
                {
                    "status": "closed",
                    "date": None,
                    "time": None,
                    "timezone": None,
                    "evidence": [scripted_model.evidence(document_id, "모집 상태: 모집 종료")],
                }
            )
        return name, args

    monkeypatch.setattr(scripted_model, "verify", verify_with_condition)

    async def assess(kind="job_discovered", revision=None):
        return await manager.run(
            AgentEvent(
                event_type=kind,
                job_id="phase2_08",
                user_id="phase2_bachelor",
                revision=revision,
            )
        )

    def approve(response):
        return approvals.respond(UUID(str(response.run_id)), True, "phase2_bachelor")

    event_trace = []

    def record(label, response):
        record = history.find(response.run_id)
        proposals, calendar = approvals.view()
        event_trace.append(
            {
                "step": label,
                "job_id": response.event.job_id,
                "revision": response.event.revision,
                "assessment_id": str(response.run_id),
                "previous_assessment_id": str(response.previous_run_id)
                if response.previous_run_id
                else None,
                "action": response.decision.action,
                "reason_code": response.decision.reason_code,
                "source_status": response.source_status,
                "verification_status": response.verification.status
                if response.verification
                else None,
                "verification_reused": response.verification_reused,
                "verification_document_reads": response.tool_calls.count("read_official_jd"),
                "token_usage": response.token_usage,
                "personal_roles": [
                    {"role_id": role.role_id, "eligibility": role.eligibility}
                    for role in (response.personalization.roles if response.personalization else [])
                ],
                "job_fingerprint": record.job_fingerprint,
                "profile_fingerprint": record.profile_fingerprint,
                "proposals": [
                    {
                        "proposal_id": str(item.run_id),
                        "action": item.action,
                        "status": item.status,
                        "calendar_id": str(item.calendar_job_id) if item.calendar_job_id else None,
                    }
                    for item in proposals
                ],
                "calendar_ids": [str(item.id) for item in calendar],
            }
        )

    initial = asyncio.run(assess())
    record("unconfirmed source discovery", initial)
    assert initial.decision.action == "hold"
    assert initial.source_status == "unverified"

    repository.confirmed = True
    verified = asyncio.run(assess())
    record("publisher evidence confirmed", verified)
    assert verified.decision.action == "recommend"
    assert verified.verification_reused is False
    assert "read_official_jd" in verified.tool_calls
    first_proposal = next(item for item in approvals.view()[0] if item.run_id == verified.run_id)
    assert first_proposal.status == "pending"
    assert approvals.view()[1] == []
    first_approval = approve(verified)
    assert first_approval and first_approval.status == "completed"
    first_calendar_id = first_approval.calendar_job_id

    repeated = asyncio.run(assess())
    record("same posting rediscovered", repeated)
    assert repeated.decision.reason_code == "DUPLICATE_EVENT"
    assert repeated.tool_calls == []

    revised = asyncio.run(assess("job_updated", "revised"))
    record("deadline amendment", revised)
    assert revised.decision.action == "update"
    revised_proposal = next(item for item in approvals.view()[0] if item.run_id == revised.run_id)
    assert revised_proposal.status == "pending"
    revised_approval = approve(revised)
    assert revised_approval and revised_approval.status == "completed"
    assert revised_approval.calendar_job_id == first_calendar_id

    revised_doc = Path(fixtures) / "documents" / "phase2_08_revised.md"
    original = revised_doc.read_text(encoding="utf-8")
    conditions = [
        ("masters_required", "필수: 학사 이상", "필수: 석사 이상", "master-required condition"),
        (
            "experience_optional_entry",
            "필수: 학사 이상",
            "필수: Python 기반 서비스 개발 경험",
            "experience requirement",
        ),
        ("preferred_changed", None, "우대: 분산 시스템 경험", "preferred condition"),
        ("closed", None, "모집 상태: 모집 종료", "recruitment closed"),
    ]
    results = []
    for condition_mode, replace_text, quote, label in conditions:
        content = (
            original.replace(replace_text, quote, 1) if replace_text else original + f"\n{quote}\n"
        )
        revised_doc.write_text(content, encoding="utf-8")
        result = asyncio.run(assess("job_updated", "revised"))
        record(label, result)
        assert result.verification_reused is False
        assert "read_official_jd" in result.tool_calls
        if condition_mode == "masters_required":
            assert result.decision.reason_code == "INELIGIBLE"
            assert result.decision.action == "silence"
            assert any(item.id == first_calendar_id for item in approvals.view()[1])
        elif condition_mode == "experience_optional_entry":
            assert result.decision.action == "update"
            changed = approve(result)
            assert changed and changed.status == "completed"
            assert changed.calendar_job_id == first_calendar_id
        elif condition_mode == "preferred_changed":
            assert result.decision.action == "update"
            changed = approve(result)
            assert changed and changed.status == "completed"
            assert changed.calendar_job_id == first_calendar_id
        else:
            assert result.decision.reason_code == "RECRUITMENT_CLOSED"
            assert result.decision.action == "silence"
            assert any(item.id == first_calendar_id for item in approvals.view()[1])
        results.append(
            {
                "condition": label,
                "action": result.decision.action,
                "reason_code": result.decision.reason_code,
                "role_eligibility": [
                    role.eligibility
                    for role in (result.personalization.roles if result.personalization else [])
                ],
                "verification_reused": result.verification_reused,
            }
        )

    assert len(approvals.view()[1]) == 1
    print(
        json.dumps(
            {
                "lifecycle_run_id": str(uuid4()),
                "job_id": "phase2_08",
                "calendar_id": str(first_calendar_id),
                "steps": event_trace,
                "condition_results": results,
                "final_proposals": [
                    {
                        "proposal_id": str(item.run_id),
                        "action": item.action,
                        "status": item.status,
                        "transitions": [transition.status for transition in item.transitions],
                        "calendar_id": str(item.calendar_job_id) if item.calendar_job_id else None,
                    }
                    for item in approvals.view()[0]
                ],
                "final_calendar_ids": [str(item.id) for item in approvals.view()[1]],
            },
            ensure_ascii=False,
        )
    )
