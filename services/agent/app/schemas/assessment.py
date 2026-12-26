from datetime import date as CalendarDate
from datetime import time as LocalTime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    computed_field,
    model_validator,
)

from app.schemas.job import FixtureId, SourceReference

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Eligibility = Literal["eligible", "ineligible", "unknown"]
FitRating = Literal["high", "partial", "low", "unknown"]
Action = Literal["recommend", "update", "hold", "silence"]


class AssessmentModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Evidence(AssessmentModel):
    document_id: FixtureId
    quote: Text


class Claim(AssessmentModel):
    text: Text
    evidence: list[Evidence] = Field(min_length=1, max_length=6)


class Requirement(Claim):
    requirement_id: FixtureId
    category: Literal["education", "experience", "graduation", "skill", "other"]


class VerifiedRole(Claim):
    role_id: FixtureId
    required: list[Requirement] = Field(max_length=20)
    preferred: list[Requirement] = Field(max_length=20)
    work_conditions: list[Claim] = Field(max_length=10)
    employment_type: Claim | None
    unrestricted_evidence: Evidence | None = None


class Conflict(AssessmentModel):
    field: Text
    sources: list[Evidence] = Field(min_length=2, max_length=6)
    resolution: Claim | None


class Deadline(AssessmentModel):
    status: Literal["scheduled", "rolling", "closed", "unknown"]
    date: CalendarDate | None
    time: LocalTime | None
    timezone: Literal["Asia/Seoul", "UTC"] | None
    evidence: list[Evidence] = Field(max_length=6)

    @model_validator(mode="after")
    def check_deadline(self):
        if self.status == "scheduled" and self.date is None:
            raise ValueError("A scheduled deadline requires a date")
        if self.status in {"unknown", "rolling"} and (self.date or self.time or self.timezone):
            raise ValueError("Unknown and rolling deadlines cannot carry an inferred date or time")
        if self.time and (not self.date or self.time.tzinfo is not None):
            raise ValueError("Use a local deadline time and a separate timezone")
        if self.status != "unknown" and not self.evidence:
            raise ValueError("A known deadline or recruitment status requires evidence")
        return self


class VerificationResult(AssessmentModel):
    status: Literal["verified", "uncertain"]
    roles: list[VerifiedRole] = Field(max_length=15)
    common_required: list[Requirement] = Field(max_length=20)
    common_preferred: list[Requirement] = Field(max_length=20)
    deadline: Deadline
    conflicts: list[Conflict] = Field(max_length=15)
    uncertainties: list[Text] = Field(max_length=15)


class ProfileReference(AssessmentModel):
    field: Literal[
        "education",
        "expected_graduation",
        "expected_graduation_date",
        "graduation_status",
        "major",
        "experience",
        "skills",
        "preferred_roles",
        "preferred_career_levels",
        "preferred_work_conditions",
        "preferred_employment_types",
        "career_goals",
        "preferred_regions",
        "application_constraints",
    ]
    index: Annotated[int, Field(ge=0)] | None


class Qualification(AssessmentModel):
    requirement_id: FixtureId
    status: Literal["met", "unmet", "unknown"]
    reason: Text
    profile_references: list[ProfileReference] = Field(max_length=6)


class Fit(AssessmentModel):
    rating: FitRating
    reason: Text
    profile_references: list[ProfileReference] = Field(max_length=6)


class PersonalRole(AssessmentModel):
    role_id: FixtureId
    qualifications: list[Qualification] = Field(max_length=40)
    capability_fit: Fit
    preference_fit: Fit
    career_value: Fit
    requirements_unrestricted: bool = False

    @computed_field
    @property
    def eligibility(self) -> Eligibility:
        if not self.qualifications:
            return "eligible" if self.requirements_unrestricted else "unknown"
        if any(item.status == "unmet" for item in self.qualifications):
            return "ineligible"
        if any(item.status == "unknown" for item in self.qualifications):
            return "unknown"
        return "eligible"


class PersonalizationResult(AssessmentModel):
    roles: list[PersonalRole] = Field(max_length=15)


class DecisionProposal(AssessmentModel):
    action: Action
    role_ids: list[FixtureId] = Field(max_length=15)
    reason: Text


class FinalDecision(DecisionProposal):
    reason_code: str
    requires_approval: bool


class ToolCall(AssessmentModel):
    name: str
    status: Literal["success", "missing", "blocked", "duplicate", "limit", "error"]
    source: SourceReference | None = None


class PreviousDecision(AssessmentModel):
    run_id: UUID
    action: Action
    role_ids: list[FixtureId]
    eligible_role_ids: list[FixtureId]
    deadline: Deadline | None
