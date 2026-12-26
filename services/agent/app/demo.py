import asyncio
from dataclasses import dataclass
from hmac import compare_digest
from typing import Annotated, Literal
from uuid import UUID, uuid5

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException
from pydantic import BaseModel, ConfigDict

from app.agents.evaluation import AgentManager, ModelFactory, fingerprint
from app.agents.model import make_chat_model, missing_model_settings
from app.broad_search import BroadSearch
from app.config import Settings
from app.paid_access import MAX_MODEL_TOKEN_USD, TAVILY_CREDIT_USD, PaidAccess, active_paid_access
from app.repositories.approval import ApprovalStore
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.repositories.history import RunHistory
from app.repositories.workspace import WorkspaceRepository
from app.schemas.assessment import Deadline, VerificationResult
from app.schemas.calendar import Approval, CalendarJob
from app.schemas.event import AgentEvent, AssessmentResponse
from app.schemas.workspace import WORKSPACE_USER, ImportBatch, ProfileInput, StoredPosting
from app.search import Finding, Outcome, SearchLedger, SearchRequest, SearchRun, SearchSession
from app.search_offline import offline_model
from app.search_provider import CorpusProvider, Hit, TavilyProvider

DEMO_USER = "phase2_bachelor"
SEARCH_FIXTURE_USER = "search_fixture_user"
REPLAY = (
    ("job_discovered", "phase2_08", None),
    ("job_discovered", "phase2_08", None),
    ("job_updated", "phase2_08", "revised"),
    ("job_discovered", "phase2_09", None),
    ("job_discovered", "phase2_02", None),
    ("job_discovered", "phase2_03", None),
    ("job_discovered", "phase2_10", None),
    ("profile_updated", "phase2_10", None),
)


class DemoRepository(WorkspaceRepository):
    promoted = False

    def read_user_profile(self, user_id):
        if user_id == WORKSPACE_USER:
            return super().read_user_profile(user_id)
        if user_id == SEARCH_FIXTURE_USER:
            profile = self.read_profile() or super().read_user_profile(DEMO_USER)
            return profile.model_copy(update={"user_id": user_id})
        if user_id != DEMO_USER:
            raise FixtureNotFound("가상 시연 사용자만 사용할 수 있습니다.")
        profile = super().read_user_profile("phase2_master" if self.promoted else DEMO_USER)
        return profile.model_copy(update={"user_id": DEMO_USER})


class DemoRun(BaseModel):
    company: str
    position: str
    assessment: AssessmentResponse
    previous_deadline: Deadline | None
    condition_changes: list[str]


def condition_changes(before: VerificationResult, after: VerificationResult) -> list[str]:
    def conditions(result: VerificationResult) -> set[str]:
        groups = [("공통", result.common_required, result.common_preferred)]
        groups.extend(
            (role.text.lstrip("# "), role.required, role.preferred) for role in result.roles
        )
        return {
            f"{scope.strip()} · {category}: {' '.join(item.text.split())}"
            for scope, required, preferred in groups
            for category, items in (("필수", required), ("우대", preferred))
            for item in items
        }

    old, new = conditions(before), conditions(after)
    return [f"추가 · {item}" for item in sorted(new - old)] + [
        f"이전 조건 · {item}" for item in sorted(old - new)
    ]


class DemoView(BaseModel):
    runs: list[DemoRun]
    approvals: list[Approval]
    jobs: list[CalendarJob]
    step: int
    total: int
    playing: bool
    mode: Literal["scripted", "openai"]
    postings: list[StoredPosting]
    profile_reassessment: bool


class ApprovalInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["approve", "reject"]


@dataclass
class ReplaySession:
    history: RunHistory
    repository: DemoRepository
    approvals: ApprovalStore
    manager: AgentManager
    lock: asyncio.Lock
    task: asyncio.Task | None = None
    profile_task: asyncio.Task | None = None
    search_task: asyncio.Task | None = None
    search_run: SearchRun | None = None

    async def verify_search_hit(
        self, item: Finding, *, live: bool, scripted: bool
    ) -> tuple[Outcome, str, UUID | None]:
        capture = item.capture
        if not capture or not capture.posting or not capture.posting.documents:
            return "unverified", "확인할 수 있는 원문이 없습니다.", None
        async with self.lock:
            if live:
                posting = capture.posting.model_copy(deep=True)
                posting.source_provenance = item.source_provenance
                if item.source_unconfirmed:
                    posting.platform_summary = "\n\n".join(doc.text for doc in posting.documents)[
                        :40_000
                    ]
                    posting.documents = []
                (saved,) = self.repository.save_postings([posting], observed=True)
                result = await self.assess_posting(saved.job_id, scripted=False)
            elif scripted and capture.fixture_id:
                result = await self.manager.run(
                    AgentEvent(
                        event_type="job_discovered",
                        job_id=capture.fixture_id,
                        user_id=SEARCH_FIXTURE_USER,
                    )
                )
            else:
                return (
                    "unverified",
                    "오프라인 상세 검증은 기본 데모의 가상 자료에서 가능합니다.",
                    None,
                )
        item.assessment_status = result.status
        if result.verification:
            item.verification_status = result.verification.status
        if result.error:
            return "unverified", result.error.message, result.run_id
        if item.source_unconfirmed:
            return (
                "unverified",
                result.decision.reason,
                result.run_id,
            )
        if result.decision.action in {"recommend", "update"}:
            return "eligible", result.decision.reason, result.run_id
        if result.decision.reason_code == "INELIGIBLE":
            return "ineligible", result.decision.reason, result.run_id
        if result.decision.reason_code == "RECRUITMENT_CLOSED":
            return "closed", result.decision.reason, result.run_id
        if result.decision.reason_code in {"DUPLICATE_EVENT", "NO_MATERIAL_CHANGE"}:
            return "duplicate", result.decision.reason, result.run_id
        return (
            "unverified",
            result.error.message if result.error else result.decision.reason,
            result.run_id,
        )

    async def assess_posting(self, job_id: str, *, scripted: bool, profile_updated: bool = False):
        revision = self.repository.current_revision(job_id)
        if revision is None:
            raise FixtureNotFound("현재 시연 세션의 가져온 공고만 평가할 수 있습니다.")
        previous = next(
            (item for item in self.history.successful() if item.response.event.job_id == job_id),
            None,
        )
        if profile_updated:
            kind = "profile_updated"
        elif previous and previous.effective_revision != revision:
            kind = "job_updated"
        else:
            kind = "job_discovered"
        return await self.manager.run(
            AgentEvent(event_type=kind, job_id=job_id, user_id=WORKSPACE_USER, revision=revision),
            use_model=not scripted,
        )

    async def reassess_profile(self, job_ids: list[str], *, scripted: bool):
        async with self.lock:
            for job_id in job_ids:
                await self.assess_posting(job_id, scripted=scripted, profile_updated=True)

    async def assess_imported(self, revisions: dict[str, str], *, scripted: bool) -> None:
        async with self.lock:
            profile = self.repository.read_user_profile(WORKSPACE_USER)
            profile_stamp = fingerprint(profile.model_dump(mode="json"))
            assessed = {
                (record.response.event.job_id, record.effective_revision)
                for record in self.history.successful()
                if record.response.event.user_id == WORKSPACE_USER
                and record.profile_fingerprint == profile_stamp
                and (
                    scripted
                    or record.response.decision.reason_code
                    not in {"DOCUMENT_UNAVAILABLE", "MODEL_REQUIRED"}
                )
            }
            for job_id, revision in revisions.items():
                if (
                    self.repository.current_revision(job_id) == revision
                    and (job_id, revision) not in assessed
                ):
                    await self.assess_posting(job_id, scripted=scripted)

    def progress(self, session_id: UUID) -> int:
        completed = {
            run.response.event.event_id
            for run in self.history.records()
            if run.response.status == "succeeded"
        }
        return next(
            (i for i in range(len(REPLAY)) if uuid5(session_id, str(i)) not in completed),
            len(REPLAY),
        )

    async def step(self, session_id: UUID) -> AssessmentResponse | None:
        async with self.lock:
            index = self.progress(session_id)
            if index == len(REPLAY):
                return None
            kind, job, revision = REPLAY[index]
            previous_profile = self.repository.promoted
            self.repository.promoted = previous_profile or kind == "profile_updated"
            result = await self.manager.run(
                AgentEvent(
                    event_type=kind,
                    job_id=job,
                    revision=revision,
                    user_id=DEMO_USER,
                    event_id=uuid5(session_id, str(index)),
                )
            )
            if result.error:
                self.repository.promoted = previous_profile
            return result

    async def play(self, session_id: UUID, interval: float) -> None:
        # Start after accepting the HTTP request. At most one runner per session.
        while True:
            result = await self.step(session_id)
            if not result or result.error or self.progress(session_id) == len(REPLAY):
                return
            await asyncio.sleep(interval)

    def view(self, session_id: UUID, *, scripted: bool) -> DemoView:
        records = self.history.records()
        previous = {item.response.run_id: item.response for item in records}
        runs = []
        for record in reversed(records):
            result = record.response
            try:
                job = self.repository.read_job_candidate(
                    result.event.job_id, record.effective_revision
                )
                company, position = job.company, job.position
            except (LookupError, OSError, ValueError):
                company, position = "공고 확인 필요", result.event.job_id
            prior = previous.get(result.previous_run_id)
            runs.append(
                DemoRun(
                    company=company,
                    position=position,
                    assessment=result,
                    previous_deadline=prior.verification.deadline
                    if prior and prior.verification
                    else None,
                    condition_changes=condition_changes(prior.verification, result.verification)
                    if prior
                    and prior.verification
                    and result.verification
                    and prior.verification.status == result.verification.status == "verified"
                    else [],
                )
            )
        approvals, jobs = self.approvals.view()
        return DemoView(
            runs=runs,
            approvals=approvals,
            jobs=jobs,
            step=self.progress(session_id),
            total=len(REPLAY),
            playing=bool(self.task and not self.task.done()),
            mode="scripted" if scripted else "openai",
            postings=self.repository.list_postings(),
            profile_reassessment=bool(self.profile_task and not self.profile_task.done()),
        )


def demo_routes(
    settings: Settings, repository: FixtureRepository, model_factory: ModelFactory | None
):
    router = APIRouter(prefix="/demo")
    sessions: dict[UUID, ReplaySession] = {}
    remaining_budget = settings.agent_demo_live_budget_usd
    live_running = False

    def live_available() -> bool:
        return remaining_budget > 0 and settings.tavily_api_key is not None

    def model_available() -> bool:
        return remaining_budget > 0 and not missing_model_settings(
            settings.model_copy(update={"langsmith_tracing": False})
        )

    def authorize(
        x_route_demo_token: str = Header(default=""), x_route_demo_session: str = Header(default="")
    ) -> UUID:
        token = (
            settings.route_agent_demo_token.get_secret_value()
            if settings.route_agent_demo_token
            else ""
        )
        if len(token) < 32 or not compare_digest(token.encode(), x_route_demo_token.encode()):
            raise HTTPException(404, detail="DEMO_NOT_AVAILABLE")
        try:
            return UUID(x_route_demo_session)
        except ValueError as exc:
            raise HTTPException(403, detail="DEMO_SESSION_REQUIRED") from exc

    def session_for(session_id: UUID) -> ReplaySession:
        if session_id not in sessions:
            history = RunHistory(settings.agent_state_path, f"demo:{session_id}")
            fixture = DemoRepository(repository.root, history)
            approvals = ApprovalStore(history, fixture, settings.openai_model)

            def audit_validation(detail: dict) -> None:
                run = session.search_run
                if not (
                    active_paid_access.get()
                    and run
                    and run.mode == "live"
                    and run.status == "running"
                ):
                    return
                if detail["kind"] == "structured_output_validation" and "attempt" not in detail:
                    return
                if detail["kind"] in {
                    "structured_output_validation",
                    "evidence_validation",
                    "evidence_validation_final",
                    "personalization_validation",
                }:
                    run.provider_events.append({"event": "assessment_validation", **detail})

            manager = AgentManager(
                settings,
                fixture,
                history,
                model_factory,
                approvals.append,
                read_action_history=approvals.action_history,
                diagnostic_sink=audit_validation,
            )
            session = ReplaySession(history, fixture, approvals, manager, asyncio.Lock())
            fixture.promoted = session.progress(session_id) == len(REPLAY)
            sessions[session_id] = session
        return sessions[session_id]

    @router.get("/state")
    async def state(session_id: Annotated[UUID, Depends(authorize)]) -> DemoView:
        return session_for(session_id).view(session_id, scripted=model_factory is not None)

    @router.get("/search")
    async def search_state(session_id: Annotated[UUID, Depends(authorize)]) -> dict:
        session = session_for(session_id)
        runs = SearchLedger(session.history).records(3)
        active = session.search_run
        views = ([active.view()] if active else []) + [
            run.view() for run in runs if not active or run.id != active.id
        ]
        return {
            "runs": views,
            "live_available": live_available(),
            "verification_available": model_available(),
        }

    def start_live(
        session: ReplaySession,
        body: SearchRequest,
        ledger: SearchLedger,
        collection: SearchRun | None = None,
    ) -> dict:
        nonlocal remaining_budget, live_running
        if live_running:
            raise HTTPException(409, detail="LIVE_SEARCH_IN_PROGRESS")
        if (collection is None and not live_available()) or (
            not body.collect_only and not model_available()
        ):
            raise HTTPException(503, detail="LIVE_SEARCH_UNAVAILABLE")
        profile = session.repository.read_profile()
        if profile is None:
            raise HTTPException(422, detail="SEARCH_PROFILE_REQUIRED")
        hints = profile.model_dump(
            mode="json",
            include={
                "skills",
                "preferred_roles",
                "preferred_career_levels",
                "graduation_status",
                "preferred_regions",
                "preferred_employment_types",
            },
        )
        if collection is None and not (
            body.keywords or hints["preferred_roles"] or hints["skills"]
        ):
            raise HTTPException(422, detail="SEARCH_TERMS_REQUIRED")
        query_limit = (
            0 if collection else min(settings.search_max_queries, 3 if body.collect_only else 5)
        )
        reservation = (
            query_limit * (2 if settings.collector_search_depth == "advanced" else 1)
            + (settings.collector_extract_limit * 2 if settings.tavily_api_key else 0)
        ) * TAVILY_CREDIT_USD + (
            0 if body.collect_only else settings.search_max_tokens * MAX_MODEL_TOKEN_USD
        )
        if remaining_budget < reservation:
            raise HTTPException(503, detail="LIVE_SEARCH_BUDGET_EXHAUSTED")
        _, calendar = session.approvals.view()
        tracked = [Hit(url=str(job.sourceUrl), title=job.position) for job in calendar]
        tracked.extend(
            Hit(url=str(job.source_url), title=job.title or "")
            for job in session.repository.list_postings()
            if job.source_url
            and job.has_official_document
            and str(job.source_url) not in {item.url for item in tracked}
        )

        async def verify_hit(item: Finding):
            return await session.verify_search_hit(item, live=True, scripted=False)

        search = BroadSearch(
            settings,
            body,
            TavilyProvider(settings, collector=True),
            hints,
            [],
            [],
            verify_hit,
            official_domains={
                domain.strip().lower()
                for domain in settings.search_official_domains.split(",")
                if domain.strip()
            },
            collection=collection,
            tracked=tracked,
            model=None if body.collect_only else lambda: make_chat_model(settings),
        )
        session.search_run = search.run
        live_running = True
        remaining_budget -= reservation

        async def run() -> None:
            nonlocal remaining_budget, live_running

            def audit(event: dict) -> None:
                search.run.provider_events.append(event)
                if (
                    event.get("provider") == "tavily"
                    and event.get("event") == "response"
                    and event.get("credits") is None
                ):
                    access.fail("tavily_usage_unavailable")

            access = PaidAccess(
                "web" if settings.search_max_queries <= 6 else "web-expanded", audit,
                continue_after_truncation=True,
            )
            token = active_paid_access.set(access)
            try:
                result = await search.run_pipeline()
                estimate = access.estimated_cost()
                result.estimated_cost_usd = estimate
                result.tavily_credits = access.measured_search_credits()
                remaining_budget = (
                    0 if estimate is None else max(0, remaining_budget + reservation - estimate)
                )
                ledger.save(result)
            finally:
                active_paid_access.reset(token)
                live_running = False

        session.search_task = asyncio.create_task(run())
        return {"id": search.run.id, "mode": search.run.mode}

    @router.post("/search", status_code=202)
    async def start_search(
        body: SearchRequest, session_id: Annotated[UUID, Depends(authorize)]
    ) -> dict:
        session = session_for(session_id)
        if session.search_task and not session.search_task.done():
            raise HTTPException(409, detail="SEARCH_IN_PROGRESS")
        ledger = SearchLedger(session.history)
        if body.live:
            return start_live(session, body, ledger)
        if body.collect_only:
            raise HTTPException(422, detail="LIVE_COLLECTION_REQUIRED")
        history = ledger.records(3)
        profile = session.repository.read_profile()
        if profile is None:
            profile = session.repository.read_user_profile(SEARCH_FIXTURE_USER)
        fields = {
            "education",
            "graduation_status",
            "expected_graduation",
            "expected_graduation_date",
            "major",
            "skills",
            "experience",
            "preferred_roles",
            "preferred_career_levels",
            "preferred_regions",
            "preferred_employment_types",
            "career_goals",
        }
        hints = profile.model_dump(mode="json", include=fields) if profile else {}
        known = [
            str(item.source_url) for item in session.repository.list_postings() if item.source_url
        ]
        known.extend(str(job.sourceUrl) for job in session.approvals.view()[1])
        known.extend(
            item.url
            for run in history
            if run.mode == "offline"
            for item in run.candidates.values()
            if item.outcome == "eligible"
        )
        known.append("https://jobs.example.test/phase2_01")

        async def verify_hit(item: Finding):
            return await session.verify_search_hit(
                item, live=False, scripted=model_factory is not None
            )

        search = SearchSession(
            settings,
            body,
            CorpusProvider(),
            hints,
            known,
            history,
            verify_hit,
        )
        session.search_run = search.run

        async def run():
            result = await search.adaptive(offline_model())
            ledger.save(result)

        session.search_task = asyncio.create_task(run())
        return {"id": search.run.id, "mode": search.run.mode}

    @router.post("/search/{run_id}/verify", status_code=202)
    async def verify_collection(
        run_id: UUID, session_id: Annotated[UUID, Depends(authorize)]
    ) -> dict:
        session = session_for(session_id)
        if session.search_task and not session.search_task.done():
            raise HTTPException(409, detail="SEARCH_IN_PROGRESS")
        ledger = SearchLedger(session.history)
        collection = ledger.find(run_id)
        if collection is None or collection.stage != "collection" or not collection.candidates:
            raise HTTPException(404, detail="COLLECTION_NOT_FOUND")
        return start_live(session, SearchRequest(live=True), ledger, collection)

    @router.post("/start", status_code=202)
    async def start(session_id: Annotated[UUID, Depends(authorize)]) -> DemoView:
        session = session_for(session_id)
        if session.task is None or session.task.done():
            session.task = asyncio.create_task(
                session.play(session_id, settings.agent_replay_interval_seconds)
            )
        return session.view(session_id, scripted=model_factory is not None)

    @router.post("/step")
    async def step(session_id: Annotated[UUID, Depends(authorize)]) -> DemoView:
        session = session_for(session_id)
        if session.task and not session.task.done():
            raise HTTPException(409, detail="REPLAY_IN_PROGRESS")
        await session.step(session_id)
        return session.view(session_id, scripted=model_factory is not None)

    @router.post("/approvals/{run_id}")
    async def respond(
        run_id: UUID, body: ApprovalInput, session_id: Annotated[UUID, Depends(authorize)]
    ) -> Approval:
        session = session_for(session_id)
        async with session.lock:
            record = session.history.find(run_id)
            result = (
                session.approvals.respond(
                    run_id, body.decision == "approve", record.response.event.user_id
                )
                if record
                else None
            )
        if result is None:
            raise HTTPException(404, detail="APPROVAL_NOT_FOUND")
        return result

    @router.post("/postings", status_code=201)
    async def import_postings(
        body: ImportBatch,
        session_id: Annotated[UUID, Depends(authorize)],
        background: BackgroundTasks,
    ) -> list[StoredPosting]:
        if any(item.source_provenance is not None for item in body.postings):
            raise HTTPException(422, detail="SOURCE_PROVENANCE_SERVER_MANAGED")
        session = session_for(session_id)
        async with session.lock:
            try:
                saved = session.repository.save_postings(body.postings)
            except FixtureNotFound as exc:
                raise HTTPException(404, detail=str(exc)) from exc
            except ValueError as exc:
                raise HTTPException(409, detail=str(exc)) from exc
            if body.auto_assess:
                background.add_task(
                    session.assess_imported,
                    {item.job_id: item.revision for item in saved},
                    scripted=model_factory is not None,
                )
            return saved

    @router.post("/postings/{job_id}/assess")
    async def assess_posting(
        job_id: str, session_id: Annotated[UUID, Depends(authorize)]
    ) -> AssessmentResponse:
        session = session_for(session_id)
        async with session.lock:
            try:
                return await session.assess_posting(job_id, scripted=model_factory is not None)
            except FixtureNotFound as exc:
                raise HTTPException(404, detail=str(exc)) from exc

    @router.get("/postings/{job_id}")
    async def inspect_posting(
        job_id: str, session_id: Annotated[UUID, Depends(authorize)], revision: str | None = None
    ) -> dict:
        try:
            return session_for(session_id).repository.inspect(job_id, revision)
        except FixtureNotFound as exc:
            raise HTTPException(404, detail=str(exc)) from exc

    @router.get("/profile")
    async def read_profile(session_id: Annotated[UUID, Depends(authorize)]) -> ProfileInput | None:
        return session_for(session_id).repository.read_profile()

    @router.post("/profile", status_code=202)
    async def save_profile(
        body: ProfileInput, session_id: Annotated[UUID, Depends(authorize)]
    ) -> dict:
        session = session_for(session_id)
        if session.profile_task and not session.profile_task.done():
            raise HTTPException(409, detail="이전 프로필 변경을 처리 중입니다.")
        async with session.lock:
            if session.profile_task and not session.profile_task.done():
                raise HTTPException(409, detail="이전 프로필 변경을 처리 중입니다.")
            changed = session.repository.write_profile(body)
            job_ids = (
                list(
                    dict.fromkeys(
                        item.response.event.job_id
                        for item in reversed(session.history.records())
                        if item.response.event.user_id == WORKSPACE_USER
                    )
                )
                if changed
                else []
            )
            if job_ids:
                session.profile_task = asyncio.create_task(
                    session.reassess_profile(job_ids, scripted=model_factory is not None)
                )
        return {"changed": changed, "queued": len(job_ids)}

    return router
