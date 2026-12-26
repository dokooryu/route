from datetime import UTC, date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, HttpUrl

from app.agents.policy import KST
from app.schemas.assessment import Deadline
from app.schemas.event import AssessmentResponse
from app.schemas.job import JobCandidate


class JobDraft(BaseModel):
    company: str = Field(min_length=1, max_length=160)
    position: str = Field(min_length=1, max_length=240)
    deadlineDate: date | None
    deadlineTime: str | None
    deadlineStatus: Literal["scheduled", "rolling"]
    sourceUrl: HttpUrl


class CalendarJob(JobDraft):
    id: UUID
    createdAt: datetime
    updatedAt: datetime


ApprovalStatus = Literal["pending", "approved", "rejected", "completed", "failed"]


class Transition(BaseModel):
    status: ApprovalStatus
    at: datetime


class Approval(BaseModel):
    run_id: UUID
    user_id: str
    job_id: str
    action: Literal["recommend", "update"]
    role_ids: list[str]
    draft: JobDraft | None
    status: ApprovalStatus = "pending"
    transitions: list[Transition]
    reason: str | None = None
    calendar_job_id: UUID | None = None


def draft_from_assessment(job: JobCandidate, result: AssessmentResponse) -> JobDraft:
    verification = result.verification
    if not verification or not job.source_url or job.source_url.username or job.source_url.password:
        raise ValueError("공고 URL 또는 검증 결과가 없습니다.")
    deadline: Deadline = verification.deadline
    if deadline.status not in {"scheduled", "rolling"}:
        raise ValueError("캘린더에 등록할 수 없는 모집 상태입니다.")
    day = deadline.date
    clock = None
    if deadline.time:
        if (
            day is None
            or deadline.timezone is None
            or deadline.time.second
            or deadline.time.microsecond
        ):
            raise ValueError("ROUTE 캘린더에서 보존할 수 없는 마감 시각입니다.")
        local = datetime.combine(
            day, deadline.time, tzinfo=UTC if deadline.timezone == "UTC" else KST
        ).astimezone(KST)
        day, clock = local.date(), local.strftime("%H:%M")
    roles = {role.role_id: role.text.lstrip("#* ").strip() for role in verification.roles}
    source = str(job.source_url).split("#", 1)[0]
    if len(source) > 2048:
        raise ValueError("공고 URL이 너무 깁니다.")
    return JobDraft(
        company=job.company.strip(),
        position=" · ".join(roles[role] for role in result.decision.role_ids),
        deadlineDate=day,
        deadlineTime=clock,
        deadlineStatus=deadline.status,
        sourceUrl=source,
    )
