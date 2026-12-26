from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, StringConstraints

FixtureId = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,63}$")]
YearMonth = Annotated[str, StringConstraints(pattern=r"^[0-9]{4}-(0[1-9]|1[0-2])$")]
DocumentKind = Literal[
    "official_jd", "role", "attachment", "previous_version", "amendment", "collected"
]


class SourceReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document_id: FixtureId
    kind: DocumentKind
    title: str | None = None
    url: HttpUrl | None = None
    origin: str | None = None
    retrieved_at: datetime | None = None
    revision: FixtureId | None = None


class SourceRedirect(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_url: HttpUrl
    status: Literal[301, 302, 303, 307, 308]
    to_url: HttpUrl


class SourceLinkEvidence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_url: HttpUrl
    target_url: HttpUrl
    anchor_text: str = Field(min_length=1, max_length=240)
    redirects: list[SourceRedirect] = Field(default_factory=list, max_length=4)


class SourceProvenance(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["confirmed", "unverified"]
    reason: str = Field(min_length=1, max_length=240)
    basis: list[str] = Field(default_factory=list, max_length=8)
    requested_url: HttpUrl
    final_url: HttpUrl
    redirects: list[SourceRedirect] = Field(default_factory=list, max_length=4)
    publisher_redirects: list[SourceRedirect] = Field(default_factory=list, max_length=4)
    publisher_name: str | None = Field(default=None, max_length=240)
    publisher_url: HttpUrl | None = None
    company_match: bool | None = None
    role_match: bool | None = None
    requested_posting_identifier: str | None = Field(default=None, max_length=160)
    posting_identifier: str | None = Field(default=None, max_length=160)
    posting_identifier_match: bool | None = None
    links: list[SourceLinkEvidence] = Field(default_factory=list, max_length=8)


class JobCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: FixtureId
    company: str
    title: str
    position: str
    education: str | None = None
    career: str | None = None
    deadline_date: date | None = None
    deadline_timezone: Literal["Asia/Seoul"] | None = None
    document_id: FixtureId
    source_url: HttpUrl | None = None
    related_documents: list[SourceReference] = Field(default_factory=list)
    platform_summary: str | None = None
    collected_metadata: dict[str, str | None] = Field(default_factory=dict)
    collected_roles: list[str] = Field(default_factory=list)
    primary_source: SourceReference | None = None
    source_provenance: SourceProvenance | None = None


class SourceDocument(BaseModel):
    document_id: FixtureId
    content: str


class UserProfile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    user_id: FixtureId
    education: str | None = None
    expected_graduation: YearMonth | None = None
    expected_graduation_date: date | None = None
    major: str | None = None
    experience: list[str] = Field(default_factory=list)
    preferred_roles: list[str] = Field(default_factory=list)
    preferred_career_levels: list[str] = Field(default_factory=list)
    skills: list[str] = Field(default_factory=list)
    preferred_work_conditions: list[str] = Field(default_factory=list)
    preferred_employment_types: list[str] = Field(default_factory=list)
    career_goals: list[str] = Field(default_factory=list)
    graduation_status: Literal["graduated", "expected", "enrolled", "other"] | None = None
    preferred_regions: list[str] = Field(default_factory=list)
    application_constraints: list[str] = Field(default_factory=list)
