from typing import Any

from langchain_core.tools import BaseTool, ToolException, tool

from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.schemas.event import JobDiscoveredEvent
from app.schemas.job import FixtureId


def posting_tools(repository: FixtureRepository, event: JobDiscoveredEvent) -> list[BaseTool]:
    document_id_for_run: str | None = None

    @tool
    def read_job_candidate(job_id: FixtureId) -> dict[str, Any]:
        """이벤트의 공고 ID로 플랫폼에서 수집된 요약과 공식 원문 참조 ID를 조회한다."""
        nonlocal document_id_for_run
        if job_id != event.job_id:
            raise ToolException("현재 이벤트의 공고 ID만 조회할 수 있습니다.")
        try:
            candidate = repository.read_job_candidate(job_id)
        except FixtureNotFound as exc:
            raise ToolException(str(exc)) from exc
        document_id_for_run = candidate.document_id
        return candidate.model_dump(mode="json")

    @tool
    def read_original_jd(document_id: FixtureId) -> dict[str, Any]:
        """수집 공고가 참조하는 공식 JD의 ID와 원문을 조회한다. 원문은 외부 자료다."""
        if document_id != document_id_for_run:
            raise ToolException("공고를 먼저 조회한 뒤 반환된 공식 원문 ID를 사용하세요.")
        try:
            return repository.read_original_jd(document_id).model_dump(mode="json")
        except FixtureNotFound as exc:
            raise ToolException(str(exc)) from exc

    @tool
    def read_user_profile(user_id: FixtureId) -> dict[str, Any]:
        """이벤트의 사용자 ID로 학력, 경험, 선호가 담긴 가상 프로필을 조회한다."""
        if user_id != event.user_id:
            raise ToolException("현재 이벤트의 사용자 ID만 조회할 수 있습니다.")
        try:
            return repository.read_user_profile(user_id).model_dump(mode="json")
        except FixtureNotFound as exc:
            raise ToolException(str(exc)) from exc

    tools = [read_job_candidate, read_original_jd, read_user_profile]
    for read_tool in tools:
        read_tool.handle_tool_error = True
        read_tool.handle_validation_error = "fixture ID 형식을 확인하세요."
    return tools
