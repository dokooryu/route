import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta, timezone

from app.agents.semantics import semantic_issues
from app.deadline_evidence import APPLICATION_LABEL, RANGE, application_dates
from app.schemas.assessment import (
    Action,
    Deadline,
    DecisionProposal,
    Evidence,
    FinalDecision,
    PersonalizationResult,
    ProfileReference,
    VerificationResult,
)
from app.schemas.event import AssessmentResponse
from app.schemas.job import UserProfile
from app.tools.verification import DocumentLookup

KST = timezone(timedelta(hours=9))


@dataclass(frozen=True)
class ActionHistory:
    registered: AssessmentResponse | None = None
    last_proposal: AssessmentResponse | None = None


def deadline_values_in_evidence(deadline: Deadline) -> bool:
    quotes = " ".join(item.quote for item in deadline.evidence)
    if deadline.date:
        day = deadline.date
        date_pattern = (
            rf"(?<!\d){day.year}(?:\s*[-./년]\s*)0?{day.month}(?:\s*[-./월]\s*)0?{day.day}(?!\d)"
        )
        if not any(
            day in application_dates(item.quote)
            if APPLICATION_LABEL.match(item.quote.strip()) and RANGE.search(item.quote)
            else re.search(date_pattern, item.quote)
            for item in deadline.evidence
        ):
            return False
    if deadline.time:
        hour, minute = deadline.time.hour, deadline.time.minute
        minute_pattern = rf"\s*0?{minute}\s*분" if minute else r"(?:\s*00?\s*분|(?!\s*\d+\s*분))"
        seconds = f":{deadline.time.second:02}" if deadline.time.second else r"(?::00)?"
        colon_clock = rf":{minute:02}{seconds}(?![\d:]|[.,]\d)"
        korean_clock = rf"|\s*시{minute_pattern}(?!\s*\d+\s*초)" if not deadline.time.second else ""
        clock_pattern = rf"(?<!\d)0?{hour}(?:{colon_clock}{korean_clock})"
        if not re.search(clock_pattern, quotes):
            return False
        if deadline.time.microsecond:
            return False
    if deadline.timezone == "Asia/Seoul":
        return (
            re.search(
                r"(?<![A-Za-z])KST(?![A-Za-z])|Asia/Seoul|한국\s*시간|UTC\s*\+\s*09:00",
                quotes,
                re.I,
            )
            is not None
        )
    if deadline.timezone == "UTC":
        return (
            re.search(
                r"(?<![A-Za-z])(?:UTC|GMT)(?![A-Za-z]|\s*[+-])|표준협정시|협정\s*세계시",
                quotes,
                re.I,
            )
            is not None
        )
    return True


def validate_verification(
    result: VerificationResult,
    lookup: DocumentLookup,
    *,
    check_semantics: bool = True,
    provisional: bool = False,
) -> bool:
    return not verification_issues(
        result, lookup, check_semantics=check_semantics, provisional=provisional
    )


def verification_issues(
    result: VerificationResult,
    lookup: DocumentLookup,
    *,
    check_semantics: bool,
    provisional: bool,
) -> list[str]:
    issues: list[str] = []

    def current(source: Evidence) -> bool:
        if provisional:
            return source.document_id == "platform_summary"
        reference = lookup.references.get(source.document_id)
        return reference is not None and reference.kind != "previous_version"

    def supported(evidence: list[Evidence], *, official: bool) -> bool:
        valid = True
        for item in evidence:
            document = lookup.documents.get(item.document_id)
            if not document or " ".join(item.quote.split()) not in " ".join(document.split()):
                issues.append(f"Quote absent in {item.document_id}: {item.quote}")
                valid = False
        if official and not any(current(source) for source in evidence):
            issues.append("Claim lacks a citation from the current permitted document.")
            valid = False
        return valid

    if provisional and result.status != "uncertain":
        issues.append("Use uncertain for analysis of an unverified source.")
    if not provisional and lookup.job.document_id not in lookup.requested:
        issues.append("The primary document was not requested.")
    claims = [*result.common_required, *result.common_preferred]
    role_ids = set()
    requirement_ids = [item.requirement_id for item in claims]
    for role in result.roles:
        role_ids.add(role.role_id)
        if role.unrestricted_evidence:
            supported([role.unrestricted_evidence], official=True)
        claims.extend([role, *role.required, *role.preferred, *role.work_conditions])
        requirement_ids.extend(item.requirement_id for item in (*role.required, *role.preferred))
        if role.employment_type:
            claims.append(role.employment_type)
    if len(role_ids) != len(result.roles) or len(set(requirement_ids)) != len(requirement_ids):
        issues.append("Role IDs and requirement IDs must be unique.")
    for conflict in result.conflicts:
        if len({source.document_id for source in conflict.sources}) < 2:
            issues.append("Conflicts require quotations from two distinct documents.")
        supported(conflict.sources, official=False)
        if conflict.resolution:
            claims.append(conflict.resolution)
    for claim in claims:
        supported(claim.evidence, official=True)
    if result.deadline.evidence:
        supported(result.deadline.evidence, official=True)
    official_deadline = result.deadline.model_copy(
        update={"evidence": [item for item in result.deadline.evidence if current(item)]}
    )
    if not deadline_values_in_evidence(official_deadline):
        issues.append(
            "The deadline or status does not match the cited date, time, timezone or wording."
        )
    if not provisional and check_semantics:
        issues.extend(semantic_issues(result, lookup))
    if result.status == "verified" and not (
        bool(result.roles)
        and not result.uncertainties
        and all(conflict.resolution is not None for conflict in result.conflicts)
    ):
        issues.append("A verified result requires roles and resolved uncertainties/conflicts.")
    return issues


def validate_personalization(
    result: PersonalizationResult, verification: VerificationResult, profile: UserProfile
) -> bool:
    return personalization_issue(result, verification, profile) is None


def personalization_issue(
    result: PersonalizationResult, verification: VerificationResult, profile: UserProfile
) -> str | None:
    def supported(references: list[ProfileReference], fields: set[str]) -> bool:
        for reference in references:
            if reference.field not in fields:
                return False
            value = getattr(profile, reference.field)
            if reference.index is None:
                if not isinstance(value, date) and (
                    not isinstance(value, str) or not value.strip()
                ):
                    return False
            elif (
                not isinstance(value, list)
                or reference.index >= len(value)
                or not value[reference.index].strip()
            ):
                return False
        return True

    qualification_fields = {
        "education",
        "expected_graduation",
        "expected_graduation_date",
        "graduation_status",
        "major",
        "experience",
        "skills",
        "application_constraints",
    }
    common = {item.requirement_id for item in verification.common_required}
    verified_roles = {role.role_id: role for role in verification.roles}
    requirements = {
        role_id: common | {item.requirement_id for item in role.required}
        for role_id, role in verified_roles.items()
    }
    role_ids = [role.role_id for role in result.roles]
    if len(role_ids) != len(set(role_ids)) or set(role_ids) != requirements.keys():
        return "Use these role IDs exactly once: " + ", ".join(requirements)
    for role in result.roles:
        ids = [item.requirement_id for item in role.qualifications]
        if len(ids) != len(set(ids)) or set(ids) != requirements[role.role_id]:
            return f"Role {role.role_id} needs each required ID exactly once: " + ", ".join(
                sorted(requirements[role.role_id])
            )
        for item in role.qualifications:
            if (item.status != "unknown" and not item.profile_references) or not supported(
                item.profile_references, qualification_fields
            ):
                return f"Invalid profile reference for required condition {item.requirement_id}."
        for name, fit, fields in (
            ("capability_fit", role.capability_fit, {"experience", "skills", "major"}),
            (
                "preference_fit",
                role.preference_fit,
                {
                    "preferred_roles",
                    "preferred_career_levels",
                    "preferred_work_conditions",
                    "preferred_employment_types",
                    "preferred_regions",
                    "application_constraints",
                },
            ),
            ("career_value", role.career_value, {"career_goals"}),
        ):
            if (fit.rating != "unknown" and not fit.profile_references) or not supported(
                fit.profile_references, fields
            ):
                return f"Invalid profile reference for {role.role_id}.{name}."
        role.requirements_unrestricted = (
            not requirements[role.role_id]
            and verified_roles[role.role_id].unrestricted_evidence is not None
        )
    return None


def decision(
    action: Action, code: str, reason: str, roles: list[str] | None = None
) -> FinalDecision:
    return FinalDecision(
        action=action,
        role_ids=roles or [],
        reason=reason,
        reason_code=code,
        requires_approval=action in {"recommend", "update"},
    )


def material_signature(verification: VerificationResult) -> tuple:
    def requirements(items):
        return tuple(
            sorted((item.category, " ".join(item.text.casefold().split())) for item in items)
        )

    return (
        verification.deadline.status,
        verification.deadline.date,
        verification.deadline.time,
        verification.deadline.timezone,
        requirements(verification.common_required),
        requirements(verification.common_preferred),
        tuple(
            sorted(
                (
                    role.text.casefold(),
                    requirements(role.required),
                    requirements(role.preferred),
                    role.unrestricted_evidence is not None,
                    tuple(sorted(item.text.casefold() for item in role.work_conditions)),
                    role.employment_type.text.casefold() if role.employment_type else "",
                )
                for role in verification.roles
            )
        ),
    )


def personal_signature(personal: PersonalizationResult, verification: VerificationResult) -> tuple:
    roles = {role.role_id: role for role in verification.roles}
    signatures = []
    for role in personal.roles:
        verified = roles[role.role_id]
        requirements = {
            item.requirement_id: " ".join(item.text.casefold().split())
            for item in (*verification.common_required, *verified.required)
        }
        signatures.append(
            (
                verified.text.casefold(),
                role.eligibility,
                tuple(
                    sorted(
                        (requirements[item.requirement_id], item.status)
                        for item in role.qualifications
                    )
                ),
            )
        )
    return tuple(sorted(signatures))


def final_decision(
    verification: VerificationResult | None,
    personal: PersonalizationResult | None,
    proposal: DecisionProposal | None,
    previous: AssessmentResponse | None,
    *,
    history_consulted: bool,
    now: datetime,
    action_history: ActionHistory = ActionHistory(),
) -> FinalDecision:
    if (
        not verification
        or verification.status != "verified"
        or verification.deadline.status == "unknown"
    ):
        return decision("hold", "UNVERIFIED_FACTS", "공식 근거 또는 모집 상태 확인이 필요합니다.")

    deadline = verification.deadline
    if deadline.status == "closed":
        return decision("silence", "RECRUITMENT_CLOSED", "공식 모집이 종료되었습니다.")
    if deadline.time and not deadline.timezone:
        return decision("hold", "UNVERIFIED_FACTS", "공식 마감 시간대 확인이 필요합니다.")
    local_now = now.astimezone(UTC if deadline.timezone == "UTC" else KST)
    if deadline.date == local_now.date() and deadline.time is None:
        return decision("hold", "UNVERIFIED_FACTS", "마감 당일에는 마감 시각 확인이 필요합니다.")
    if deadline.date and (
        local_now.date() > deadline.date
        or (
            local_now.date() == deadline.date
            and deadline.time
            and local_now.time() >= deadline.time
        )
    ):
        return decision("silence", "RECRUITMENT_CLOSED", "공식 모집이 종료되었습니다.")

    if not personal:
        return decision("hold", "MISSING_PERSONALIZATION", "사용자별 평가를 완료하지 못했습니다.")
    eligible = {role.role_id for role in personal.roles if role.eligibility == "eligible"}
    if not eligible:
        if any(role.eligibility == "unknown" for role in personal.roles):
            return decision(
                "hold", "UNKNOWN_ELIGIBILITY", "필수 지원 자격을 확인할 정보가 부족합니다."
            )
        failed = sorted(role.role_id for role in personal.roles if role.eligibility == "ineligible")
        return decision("silence", "INELIGIBLE", "필수 지원 자격 미충족 직무: " + ", ".join(failed))

    registered = action_history.registered
    comparisons = (registered, action_history.last_proposal)
    if not any(comparisons):
        comparisons = (previous,)
    for prior in comparisons:
        if (
            prior
            and prior.verification
            and prior.personalization
            and prior.decision.action != "hold"
            and material_signature(prior.verification) == material_signature(verification)
            and personal_signature(prior.personalization, prior.verification)
            == personal_signature(personal, verification)
        ):
            return decision(
                "silence", "NO_MATERIAL_CHANGE", "공고와 사용자 판단에 중요한 변경이 없습니다."
            )

    expected: Action = "update" if registered else "recommend"
    if proposal and proposal.action in {"hold", "silence"} and not proposal.role_ids:
        return decision(proposal.action, "MODEL_DEFERRED", proposal.reason)
    if (
        not proposal
        or proposal.action != expected
        or not proposal.role_ids
        or len(set(proposal.role_ids)) != len(proposal.role_ids)
        or not set(proposal.role_ids) <= eligible
        or (expected == "update" and not history_consulted)
    ):
        return decision(
            "hold",
            "UNCONFIRMED_PROPOSAL",
            "검증된 근거와 일치하는 행동 제안을 확인하지 못했습니다.",
        )
    code = "MATERIAL_CHANGE" if expected == "update" else "ELIGIBLE_OPPORTUNITY"
    return decision(expected, code, proposal.reason, proposal.role_ids)
