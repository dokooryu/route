import hashlib
import re
from pathlib import Path

from pydantic import TypeAdapter

from app.config import SERVICE_ROOT
from app.schemas.event import AgentEvent
from app.schemas.job import JobCandidate, SourceDocument, UserProfile


class FixtureNotFound(LookupError):
    pass


class FixtureRepository:
    def __init__(self, root: Path = SERVICE_ROOT / "fixtures") -> None:
        self.root = root.resolve()

    def _read(self, collection: str, fixture_id: str, extension: str) -> str:
        path = self._path(collection, fixture_id, extension)
        return path.read_text(encoding="utf-8")

    def _path(self, collection: str, fixture_id: str, extension: str) -> Path:
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", fixture_id):
            raise FixtureNotFound(f"{collection}의 fixture ID 형식이 올바르지 않습니다.")
        directory = self.root / collection
        path = (directory / f"{fixture_id}.{extension}").resolve()
        if path.parent != directory or not path.is_file():
            raise FixtureNotFound(f"{collection}에서 '{fixture_id}' fixture를 찾을 수 없습니다.")
        return path

    def read_job_candidate(self, job_id: str, revision: str | None = None) -> JobCandidate:
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", job_id):
            raise FixtureNotFound("공고 fixture ID 형식이 올바르지 않습니다.")
        content = (
            self._read("jobs", job_id, "json")
            if revision is None
            else self._read(f"job_revisions/{job_id}", revision, "json")
        )
        job = JobCandidate.model_validate_json(content)
        if job.job_id != job_id:
            raise ValueError("공고 fixture의 ID와 파일명이 일치해야 합니다.")
        return job

    def document_stamp(self, document_id: str) -> str | None:
        try:
            with self._path("documents", document_id, "md").open("rb") as source:
                return hashlib.file_digest(source, "sha256").hexdigest()
        except (FixtureNotFound, OSError):
            return None

    def read_original_jd(self, document_id: str) -> SourceDocument:
        return SourceDocument(
            document_id=document_id, content=self._read("documents", document_id, "md")
        )

    def read_user_profile(self, user_id: str) -> UserProfile:
        profile = UserProfile.model_validate_json(self._read("profiles", user_id, "json"))
        if profile.user_id != user_id:
            raise ValueError("프로필 fixture의 ID와 파일명이 일치해야 합니다.")
        return profile

    def read_scenarios(self) -> dict[str, list[AgentEvent]]:
        return TypeAdapter(dict[str, list[AgentEvent]]).validate_json(
            (self.root / "scenarios.json").read_bytes()
        )

    def current_revision(self, job_id: str) -> str | None:
        return None
