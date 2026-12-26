from sqlite3 import Error as SQLiteError
from uuid import UUID

from fastapi import Depends, FastAPI, HTTPException, Response

from app.agents.evaluation import AgentManager, ModelFactory
from app.agents.manager import run_agent
from app.config import Settings
from app.demo import demo_routes
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.event import AgentEvent, AgentRunResponse, AssessmentResponse, JobDiscoveredEvent
from app.schemas.job import JobCandidate


def create_app(
    settings: Settings | None = None,
    *,
    repository: FixtureRepository | None = None,
    history: RunHistory | None = None,
    model_factory: ModelFactory | None = None,
    fixture_evaluation: bool = False,
    demo_model_factory: ModelFactory | None = None,
) -> FastAPI:
    settings = settings if settings is not None else Settings()
    repository = repository if repository is not None else FixtureRepository()
    history = history if history is not None else RunHistory(settings.agent_state_path)
    manager = AgentManager(settings, repository, history, model_factory)
    app = FastAPI(title="ROUTE Career Agent", version="0.3.0")
    app.include_router(demo_routes(settings, repository, demo_model_factory))

    def require_fixture_evaluation() -> None:
        if not fixture_evaluation:
            raise HTTPException(403, detail="FIXTURE_EVALUATION_ONLY")

    evaluation_only = [Depends(require_fixture_evaluation)]

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok", "app_env": settings.app_env}

    @app.get("/fixtures/jobs/{job_id}")
    def get_job(job_id: str) -> JobCandidate:
        try:
            return repository.read_job_candidate(job_id)
        except FixtureNotFound as exc:
            raise HTTPException(
                status_code=404, detail={"code": "JOB_NOT_FOUND", "message": str(exc)}
            ) from exc

    @app.post(
        "/agent/run",
        dependencies=evaluation_only,
        responses={status: {"model": AssessmentResponse} for status in (409, 502, 503, 504)},
    )
    async def assess_event(event: AgentEvent, response: Response) -> AssessmentResponse:
        result = await manager.run(event)
        if result.error:
            response.status_code = {
                "EVENT_ID_CONFLICT": 409,
                "CONFIGURATION_ERROR": 503,
                "AGENT_TIMEOUT": 504,
            }.get(result.error.code, 502)
        return result

    @app.get("/fixtures/scenarios")
    def get_scenarios() -> dict[str, list[AgentEvent]]:
        try:
            return repository.read_scenarios()
        except FileNotFoundError as exc:
            raise HTTPException(404, detail={"code": "SCENARIOS_NOT_FOUND"}) from exc

    @app.get("/agent/runs/{run_id}", dependencies=evaluation_only)
    async def get_run(run_id: UUID) -> AssessmentResponse:
        async with manager.lock:
            try:
                record = history.find(run_id)
            except (OSError, ValueError, SQLiteError) as exc:
                raise HTTPException(502, detail={"code": "HISTORY_ERROR"}) from exc
        if record is None:
            raise HTTPException(404, detail={"code": "RUN_NOT_FOUND"})
        return record.response

    @app.post(
        "/agent/run/legacy",
        dependencies=evaluation_only,
        deprecated=True,
        responses={502: {"model": AgentRunResponse}, 503: {"model": AgentRunResponse}},
    )
    def execute_legacy_agent(event: JobDiscoveredEvent, response: Response) -> AgentRunResponse:
        result = run_agent(event, settings, repository)
        if result.error:
            response.status_code = 503 if result.error.code == "CONFIGURATION_ERROR" else 502
        return result

    return app


app = create_app()
