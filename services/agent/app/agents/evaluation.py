import asyncio
import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from sqlite3 import Error as SQLiteError
from time import perf_counter
from uuid import UUID, uuid4

from langchain.agents.structured_output import StructuredOutputError
from langchain_core.callbacks import UsageMetadataCallbackHandler
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import HumanMessage

from app.agents.model import (
    ModelOutputError,
    make_chat_model,
    missing_model_settings,
    model_tracing,
)
from app.agents.policy import ActionHistory, decision, final_decision
from app.agents.workflow import Workflow
from app.config import Settings
from app.paid_access import PaidAccessError, mark_paid_failure
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.repositories.history import RunHistory, RunRecord
from app.schemas.assessment import FinalDecision
from app.schemas.event import AgentEvent, AssessmentResponse, RunError
from app.schemas.workspace import WORKSPACE_USER
from app.search_budget import SearchLimit
from app.tools.verification import PLATFORM, DocumentLookup

ModelFactory = Callable[[Settings], BaseChatModel]


def fingerprint(value) -> str:
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def job_fingerprint(lookup: DocumentLookup, model: str | None) -> str:
    return fingerprint(
        {
            "job": lookup.job.model_dump(mode="json"),
            "documents": {
                item: lookup.repository.document_stamp(item) for item in lookup.references
            },
            "model": model,
            "policy": 7,
        }
    )


@dataclass
class AssessmentRun:
    event: AgentEvent
    run_id: UUID = field(default_factory=uuid4)
    started: float = field(default_factory=perf_counter)
    job_fingerprint: str | None = None
    profile_fingerprint: str | None = None
    revision: str | None = None
    previous: AssessmentResponse | None = None
    workflow: Workflow | None = None
    reused: bool = False
    usage: UsageMetadataCallbackHandler = field(default_factory=UsageMetadataCallbackHandler)
    cached: AssessmentResponse | None = None
    use_model: bool = True
    source_status: str | None = None
    source_reason: str | None = None

    def response(self, result: FinalDecision, error: RunError | None = None) -> AssessmentResponse:
        calls = self.workflow.lookup.calls if self.workflow else []
        sources = (
            {source.document_id: source for source in self.cached.sources} if self.cached else {}
        )
        if self.workflow:
            sources[PLATFORM.document_id] = PLATFORM.model_copy(
                update={"url": self.workflow.lookup.job.source_url}
            )
        for call in calls:
            if call.source and call.status == "success":
                sources[call.source.document_id] = call.source
        return AssessmentResponse(
            run_id=self.run_id,
            event=self.event,
            status="failed" if error else "succeeded",
            final_response=None if error else result.reason,
            decision=result,
            source_status=self.source_status,
            source_reason=self.source_reason,
            error=error,
            verification=self.workflow.verification if self.workflow else None,
            verification_reused=self.reused,
            personalization=self.workflow.personal if self.workflow else None,
            tool_calls=[call.name for call in calls],
            tool_log=calls,
            sources=list(sources.values()),
            retries=self.workflow.lookup.retries if self.workflow else [],
            token_usage=self.usage.usage_metadata,
            previous_run_id=self.previous.run_id if self.previous else None,
            elapsed_ms=round((perf_counter() - self.started) * 1000, 2),
        )

    def error(self, code: str, message: str) -> AssessmentResponse:
        return self.response(decision("hold", code, message), RunError(code=code, message=message))


class AgentManager:
    def __init__(
        self,
        settings: Settings,
        repository: FixtureRepository,
        history: RunHistory,
        model_factory: ModelFactory | None = None,
        record_run: Callable[[RunRecord], None] | None = None,
        clock: Callable[[], datetime] | None = None,
        read_action_history: Callable[[str, str], ActionHistory] | None = None,
        diagnostic_sink: Callable[[dict], None] | None = None,
    ):
        self.settings = settings
        self.repository = repository
        self.history = history
        self.model_factory = model_factory
        self.record_run = record_run or history.append
        self.clock = clock or (lambda: datetime.now(UTC))
        self.read_action_history = read_action_history
        self.diagnostic_sink = diagnostic_sink
        self.lock = asyncio.Lock()

    async def run(self, event: AgentEvent, *, use_model: bool = True) -> AssessmentResponse:
        run = AssessmentRun(event, use_model=use_model)
        timeout = self.settings.agent_timeout_seconds
        try:
            await asyncio.wait_for(self.lock.acquire(), timeout)
        except TimeoutError:
            return run.error("AGENT_TIMEOUT", "대기 시간이 실행 한도를 초과했습니다.")
        try:
            try:
                async with asyncio.timeout(max(0, timeout - (perf_counter() - run.started))):
                    response = await self.assess(run)
            except TimeoutError:
                mark_paid_failure("assessment_timeout")
                response = run.error("AGENT_TIMEOUT", "실행 시간이 한도를 초과했습니다.")
            except ModelOutputError as exc:
                mark_paid_failure(exc.code.lower())
                response = run.error(exc.code, str(exc))
            except StructuredOutputError:
                response = run.error(
                    "MODEL_SCHEMA_INVALID", "구조화 응답을 한 번 교정했으나 검증에 실패했습니다."
                )
            except PaidAccessError as exc:
                response = run.error(str(exc), "승인된 외부 호출 범위에서 검증을 중단했습니다.")
            except SearchLimit as exc:
                response = run.error(str(exc), "탐색과 상세 검증의 공통 예산에 도달했습니다.")
            except Exception:
                mark_paid_failure("assessment_execution_error")
                response = run.error(
                    "AGENT_EXECUTION_ERROR", "검증 또는 모델 실행을 완료하지 못했습니다."
                )
            try:
                self.record_run(
                    RunRecord(
                        recorded_at=datetime.now(UTC),
                        job_fingerprint=run.job_fingerprint,
                        profile_fingerprint=run.profile_fingerprint,
                        effective_revision=run.revision,
                        response=response,
                    )
                )
            except (OSError, ValueError, SQLiteError):
                return run.error("HISTORY_ERROR", "로컬 판단 기록을 저장하지 못했습니다.")
            return response
        finally:
            self.lock.release()

    async def assess(self, run: AssessmentRun) -> AssessmentResponse:
        event = run.event
        successful = list(self.history.successful())
        if event.event_id:
            duplicate = next(
                (
                    record
                    for record in self.history.records()
                    if record.response.status == "succeeded"
                    and record.response.event.event_id == event.event_id
                ),
                None,
            )
            if duplicate:
                if duplicate.response.event != event:
                    return run.error(
                        "EVENT_ID_CONFLICT", "같은 이벤트 ID에 다른 요청이 기록되어 있습니다."
                    )
                run.previous = duplicate.response
                return run.response(
                    decision("silence", "DUPLICATE_EVENT", "이미 처리한 이벤트입니다.")
                )

        related = [
            record
            for record in successful
            if record.response.event.job_id == event.job_id
            and record.response.event.user_id == event.user_id
        ]
        latest = related[0] if related else None
        previous = next(
            (
                record
                for record in related
                if record.response.decision.action != "hold"
                and record.response.verification
                and record.response.personalization
            ),
            latest,
        )
        run.previous = previous.response if previous else None
        run.revision = event.revision
        if event.event_type == "profile_updated" and not run.revision and latest:
            run.revision = latest.effective_revision
        try:
            job = self.repository.read_job_candidate(event.job_id, run.revision)
            profile = self.repository.read_user_profile(event.user_id)
        except FixtureNotFound:
            return run.response(
                decision("hold", "FIXTURE_MISSING", "공고 또는 사용자 fixture를 찾을 수 없습니다.")
            )

        if job.source_provenance is not None:
            run.source_status = job.source_provenance.status
            run.source_reason = job.source_provenance.reason
        elif job.job_id.startswith("local_"):
            run.source_status = "unverified"
            run.source_reason = "기업과 발행처의 연결 근거가 저장되지 않았습니다."
        else:
            run.source_status = "fixture"
            run.source_reason = "로컬 평가 fixture 자료입니다."

        lookup = DocumentLookup(self.repository, job, self.settings.agent_document_lookups, [], [])
        run.job_fingerprint = job_fingerprint(lookup, self.settings.openai_model)
        run.profile_fingerprint = fingerprint(profile.model_dump(mode="json"))
        if (
            latest
            and latest.job_fingerprint == run.job_fingerprint
            and latest.profile_fingerprint == run.profile_fingerprint
            and latest.response.decision.action != "hold"
        ):
            return run.response(
                decision(
                    "silence", "DUPLICATE_EVENT", "동일한 공고 및 사용자 상태를 이미 평가했습니다."
                )
            )

        if not run.use_model:
            if not any(self.repository.document_stamp(key) for key in lookup.references):
                return run.response(
                    decision(
                        "hold",
                        "DOCUMENT_UNAVAILABLE",
                        "확인할 수 있는 JD가 없습니다. 공식 원문을 추가해 주세요.",
                    )
                )
            return run.response(
                decision(
                    "hold",
                    "MODEL_REQUIRED",
                    "자료를 저장했습니다. 지원 자격 판단은 실제 모델 모드에서 실행할 수 있습니다.",
                )
            )
        private = event.user_id == WORKSPACE_USER
        settings = (
            self.settings.model_copy(update={"langsmith_tracing": False})
            if private
            else self.settings
        )
        missing = missing_model_settings(settings, needs_openai=self.model_factory is None)
        if missing:
            return run.error(
                "CONFIGURATION_ERROR", f"환경변수를 설정하세요 ({', '.join(missing)})."
            )

        cached = self.history.cached_verification(
            run.job_fingerprint, self.settings.verification_cache_seconds
        )
        run.cached = cached.response if cached else None
        run.reused = run.cached is not None
        action_history = (
            self.read_action_history(event.job_id, event.user_id)
            if self.read_action_history
            else ActionHistory()
        )
        evaluated_previous = run.previous
        run.previous = action_history.registered or action_history.last_proposal or run.previous
        now = self.clock()

        def diagnostic_sink(detail: dict) -> None:
            if callable(self.diagnostic_sink):
                self.diagnostic_sink(
                    {
                        **detail,
                        "assessment_id": str(run.run_id),
                        "job_id": event.job_id,
                    }
                )

        run.workflow = Workflow(
            lookup,
            profile,
            run.previous,
            verification=run.cached.verification if run.cached else None,
            private_profile=private,
            provisional_source=run.source_status == "unverified",
            diagnostic_sink=diagnostic_sink if callable(self.diagnostic_sink) else None,
        )
        context = {
            "event_type": event.event_type,
            "source_status": run.source_status,
            "source_reason": run.source_reason,
            "verification_reused": run.reused,
            "verification_roles_available": bool(
                run.workflow.verification and run.workflow.verification.roles
            ),
            "previous_available": run.previous is not None,
            "calendar_registered": action_history.registered is not None,
            "as_of_utc": now.isoformat(),
        }
        with model_tracing(settings):
            model = (self.model_factory or make_chat_model)(settings)
            graph = run.workflow.build(model)
            result = await graph.ainvoke(
                {"messages": [HumanMessage(content=json.dumps(context))]},
                config={
                    "run_id": run.run_id,
                    "recursion_limit": 20,
                    "callbacks": [run.usage],
                    "metadata": {
                        "route_agent_stage": "manager",
                        "route_assessment_id": str(run.run_id),
                        "route_job_id": event.job_id,
                    },
                },
            )
        final = final_decision(
            run.workflow.verification,
            run.workflow.personal,
            result.get("structured_response"),
            evaluated_previous,
            history_consulted=run.workflow.history_consulted,
            now=self.clock(),
            action_history=action_history,
        )
        if run.source_status == "unverified":
            final = decision(
                "hold",
                "SOURCE_UNCONFIRMED",
                (
                    "수집 본문을 잠정 분석했습니다. 발행처 확인이 필요해 추천과 일정 제안을 보류했습니다."
                    if run.workflow.verification
                    else "발행처와 원문 근거 확인이 필요해 추천과 일정 제안을 보류했습니다."
                ),
            )
        return run.response(final)
