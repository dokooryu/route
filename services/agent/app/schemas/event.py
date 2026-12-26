from typing import Literal
from uuid import UUID

from langchain_core.messages.ai import UsageMetadata
from pydantic import BaseModel, ConfigDict, Field

from app.schemas.assessment import (
    FinalDecision,
    PersonalizationResult,
    ToolCall,
    VerificationResult,
)
from app.schemas.job import FixtureId, SourceReference


class JobDiscoveredEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event_type: Literal["job_discovered"]
    job_id: FixtureId
    user_id: FixtureId


class AgentEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    event_type: Literal["job_discovered", "job_updated", "profile_updated"]
    job_id: FixtureId
    user_id: FixtureId
    revision: FixtureId | None = None
    event_id: UUID | None = None


class RunError(BaseModel):
    code: str
    message: str


class AgentRunResponse(BaseModel):
    run_id: UUID
    status: Literal["succeeded", "failed"]
    final_response: str | None = None
    tool_calls: list[str]
    elapsed_ms: float
    error: RunError | None = None


class AssessmentResponse(AgentRunResponse):
    event: AgentEvent
    decision: FinalDecision
    source_status: Literal["confirmed", "unverified", "fixture"] | None = None
    source_reason: str | None = None
    verification: VerificationResult | None = None
    verification_reused: bool = False
    personalization: PersonalizationResult | None = None
    tool_log: list[ToolCall] = Field(default_factory=list)
    sources: list[SourceReference] = Field(default_factory=list)
    retries: list[str] = Field(default_factory=list)
    token_usage: dict[str, UsageMetadata] = Field(default_factory=dict)
    previous_run_id: UUID | None = None
