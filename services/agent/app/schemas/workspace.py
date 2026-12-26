from datetime import UTC, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, StringConstraints, model_validator

from app.schemas.job import FixtureId, SourceProvenance, UserProfile

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=240)]
DocumentText = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=40_000)
]
Origin = Literal["user_text", "user_official_jd", "json_jd", "public_page", "public_excerpt"]
WORKSPACE_USER = "workspace_user"


class WorkspaceDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Label | None = None
    kind: Literal["official_jd", "role", "attachment", "previous_version", "amendment"] = (
        "official_jd"
    )
    origin: Origin = "user_official_jd"
    url: HttpUrl | None = None
    text: DocumentText
    retrieved_at: datetime | None = None


class PostingInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    job_id: FixtureId | None = None
    source_url: HttpUrl | None = None
    company: Label | None = None
    title: Label | None = None
    roles: list[Label] = Field(default_factory=list, max_length=15)
    platform_summary: DocumentText | None = None
    collected_metadata: dict[str, str | None] = Field(default_factory=dict, max_length=12)
    documents: list[WorkspaceDocument] = Field(default_factory=list, max_length=6)
    source_provenance: SourceProvenance | None = None
    warnings: list[Label] = Field(default_factory=list, max_length=12)
    captured_at: datetime = Field(default_factory=lambda: datetime.now(UTC))

    @model_validator(mode="after")
    def validate_sources(self):
        if not (self.source_url or self.platform_summary or self.documents):
            raise ValueError("URL, 수집 요약 또는 JD를 입력하세요.")
        if sum(item.kind == "official_jd" for item in self.documents) > 1:
            raise ValueError("현재 공식 JD는 한 건만 지정하세요.")
        for url in (self.source_url, *(item.url for item in self.documents)):
            if url and (url.username or url.password or len(str(url)) > 2048):
                raise ValueError("계정 정보가 없는 2,048자 이내 URL을 사용하세요.")
        if (
            sum(len(item.text) for item in self.documents) + len(self.platform_summary or "")
            > 70_000
        ):
            raise ValueError("공고에 포함된 텍스트는 70,000자까지 입력할 수 있습니다.")
        if any(
            len(key) > 48 or (value is not None and len(value) > 400)
            for key, value in self.collected_metadata.items()
        ):
            raise ValueError("수집 필드가 너무 깁니다.")
        return self


class ImportBatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    postings: list[PostingInput] = Field(min_length=1, max_length=20)
    auto_assess: bool = False


class ProfileInput(UserProfile):
    user_id: Literal["workspace_user"] = WORKSPACE_USER

    @model_validator(mode="after")
    def bounded_profile(self):
        if (
            self.expected_graduation
            and self.expected_graduation_date
            and self.expected_graduation_date.isoformat()[:7] != self.expected_graduation
        ):
            raise ValueError("졸업 예정 월과 날짜가 일치하지 않습니다.")
        values = self.model_dump(exclude={"user_id"})
        for value in values.values():
            if isinstance(value, list) and (
                len(value) > 20 or any(not item.strip() or len(item) > 500 for item in value)
            ):
                raise ValueError("목록은 최대 20개, 항목당 최대 500자까지 입력할 수 있습니다.")
            if isinstance(value, str) and len(value) > 240:
                raise ValueError("프로필 필드는 최대 240자까지 입력할 수 있습니다.")
        return self


class StoredPosting(BaseModel):
    job_id: FixtureId
    revision: FixtureId
    source_url: HttpUrl | None
    company: str | None
    title: str | None
    roles: list[str]
    warnings: list[str]
    captured_at: datetime
    documents: list[dict]
    has_official_document: bool
