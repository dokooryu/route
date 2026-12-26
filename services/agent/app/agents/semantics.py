import re
from dataclasses import dataclass
from datetime import date
from unicodedata import normalize

from app.schemas.assessment import Requirement, VerificationResult
from app.tools.verification import DocumentLookup

LABEL = re.compile(
    r"^(?:(공통|common)\s+)?(필수(?:\s*조건)?|지원\s*자격|우대(?:\s*조건)?|preferred|desirable|required|mandatory|minimum(?: qualifications)?)\s*[:：]\s*",
    re.I,
)
PREFERRED = ("우대", "preferred", "desirable")
QUALIFIED = re.compile(
    r"(학사|석사|박사|전문학사|졸업\s*예정|bachelor|master|doctorate|phd|expected graduation|\d+\s*(년|years?))",
    re.I,
)
MANDATORY_TAIL = re.compile(r"(이상|필수|지원\s*가능|at least|required|minimum)", re.I)
PREFERRED_TAIL = re.compile(r"(?:우대(?:합니다)?|preferred|desirable)[.!。]?$", re.I)
DEADLINE_LINE = re.compile(
    r"^(?:최종\s*)?(?:(?:접수|지원|모집)\s*)?(?:마감(?:기한|일|시각)?|deadline)(?=\s|[:：]|$)"
)
DATE_TOKEN = re.compile(r"(?<!\d)(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})(?!\d)")
DATE_CHANGE = re.compile(
    r"(?:기존.+에서.+(?:연장|변경)|from .+ to .+|최신\s*마감|new deadline)", re.I
)
CLOSED = re.compile(
    r"^(?:현재\s*)?(?:(?:모집|채용|접수|지원)\s*(?:종료|마감)(?:되었습니다|됨)?|(?:applications|recruitment)\s+(?:are\s+|is\s+)?closed)[.!。]?$",
    re.I,
)
STATUS = re.compile(r"^(?:모집\s*상태|접수\s*상태|상태|(?:recruitment )?status)\s*[:：]\s*", re.I)
ROLLING = re.compile(r"상시\s*(?:채용|모집|접수)|rolling (?:basis|applications|recruitment)", re.I)
SOFT_SECTION = re.compile(
    r"^[^\w]*(?:이런\s*분(?:과\s*함께\s*하고\s*싶어요|이라면\s*더욱\s*좋아요)|"
    r"인재상|우대(?:\s*사항|\s*조건)?|선호\s*(?:역량|조건)|"
    r"preferred qualifications|nice to have)[^\w]*$",
    re.I,
)
DUTY_SECTION = re.compile(
    r"^[^\w]*(?:담당\s*업무|주요\s*업무|수행\s*업무|responsibilities|what you(?:'|’)ll do)[^\w]*$",
    re.I,
)
EXPLICIT_MANDATORY = re.compile(
    r"필수|지원\s*자격|지원\s*가능|must|required|mandatory|minimum|at least|\d+\s*년\s*이상",
    re.I,
)
COMMON_SECTION = re.compile(r"^(?:공통|전체|common|all roles)\b", re.I)
UNRESTRICTED = re.compile(
    r"(?:공통\s+)?(?:지원\s*자격(?:에|은)?|필수\s*(?:지원\s*)?조건(?:이|은)?)\s*[:：]?\s*"
    r"(?:별도(?:의)?\s*)?(?:제한(?:\s*사항)?(?:이|은)?\s*)?(?:없음|없습니다)|"
    r"no (?:mandatory (?:eligibility )?requirements|eligibility (?:requirements|restrictions))",
    re.I,
)


def content(line: str) -> str:
    return " ".join(normalize("NFKC", line).strip().lstrip("-*• ").casefold().split())


def clause(line: str) -> str:
    return LABEL.sub("", content(line)).strip(" .。")


@dataclass(frozen=True)
class Condition:
    document: str
    line: str
    level: str
    scope: str | None


def semantic_issues(result: VerificationResult, lookup: DocumentLookup) -> list[str]:
    claims: list[tuple[Requirement, str, str | None]] = []
    headings: dict[tuple[str, str], str] = {}
    issues: list[str] = []
    for role in result.roles:
        for item in role.evidence:
            heading = item.document_id, content(item.quote.lstrip("# "))
            if heading in headings and headings[heading] != role.role_id:
                issues.append(f"{item.document_id}: 같은 직무 인용을 여러 역할에 적용했습니다.")
            headings[heading] = role.role_id
        claims.extend((item, "required", role.role_id) for item in role.required)
        claims.extend((item, "preferred", role.role_id) for item in role.preferred)
    claims.extend((item, "required", None) for item in result.common_required)
    claims.extend((item, "preferred", None) for item in result.common_preferred)

    conditions: list[Condition] = []
    unrestricted: set[tuple[str, str, str | None]] = set()
    closed = False
    rolling = False
    reported_deadlines: set[date] = set()
    amended_deadlines: set[date] = set()
    document_deadline_dates: dict[str, list[tuple[date, str]]] = {}
    document_rolling_quotes: dict[str, str] = {}
    nonmandatory_lines: dict[tuple[str, str], str] = {}
    for document_id, document in lookup.documents.items():
        reference = lookup.references.get(document_id)
        if not reference or reference.kind == "previous_version":
            continue
        section = None
        level = None
        common_section = False
        deadline_label_pending = False
        nonmandatory_section = False
        section_kind = None
        for raw in document.splitlines():
            line = content(raw)
            if not line:
                continue
            if raw.strip().startswith("<!--"):
                nonmandatory_section = False
                deadline_label_pending = False
                continue
            heading = line.lstrip("# ") if line.startswith("#") else line
            if (
                line.startswith("#")
                or SOFT_SECTION.fullmatch(heading)
                or DUTY_SECTION.fullmatch(heading)
            ):
                deadline_label_pending = False
                title = heading
                nonmandatory_kind = (
                    "soft"
                    if SOFT_SECTION.fullmatch(title)
                    else "duty"
                    if DUTY_SECTION.fullmatch(title)
                    else None
                )
                nonmandatory_section = bool(nonmandatory_kind)
                if nonmandatory_section:
                    section_kind = nonmandatory_kind
                    section = None
                    common_section = False
                    level = None
                    continue
                common_section = bool(COMMON_SECTION.search(title))
                # A known role heading governs the text until the next heading.
                heading = headings.get((document_id, title))
                if heading is not None:
                    section = heading
                elif COMMON_SECTION.search(title) or raw.startswith("# "):
                    section = None
                elif re.search(r"마감|접수|deadline", title):
                    section = None
                elif not re.search(r"필수|우대|자격|required|preferred", title):
                    section = f"heading:{title}"
                level = LABEL.match(title + ":")
                continue
            if nonmandatory_section:
                nonmandatory_lines[(document_id, line)] = section_kind
            if UNRESTRICTED.fullmatch(line.rstrip(".!。")):
                scope = None if common_section or line.startswith("공통 ") else section
                if (
                    scope is not None
                    or common_section
                    or line.startswith("공통 ")
                    or len(result.roles) == 1
                ):
                    unrestricted.add((document_id, line, scope))
                continue
            status = STATUS.sub("", line)
            closed |= CLOSED.fullmatch(status) is not None and (
                status != line
                or "종료" in status
                or "closed" in status
                or bool(re.search(r"되었습니다|됨", status))
            )
            has_rolling_phrase = ROLLING.search(status) is not None and (
                status != line
                or len(line.split()) <= 3
                or re.search(r"채용\s*시\s*마감", status) is not None
            )
            rolling |= has_rolling_phrase
            if has_rolling_phrase:
                document_rolling_quotes.setdefault(document_id, raw)
            deadline_label = DEADLINE_LINE.search(line) is not None
            deadline_candidate = (
                deadline_label
                or deadline_label_pending
                or (reference.kind == "amendment" and DATE_CHANGE.search(line))
            )
            if deadline_label:
                deadline_label_pending = True
            elif deadline_label_pending:
                deadline_label_pending = False
            if deadline_candidate:
                dates = []
                for token in DATE_TOKEN.finditer(line):
                    try:
                        dates.append(date(*map(int, token.groups())))
                    except ValueError:
                        issues.append(f"{document_id}: 유효하지 않은 날짜가 기재되어 있습니다.")
                if reference.kind == "amendment":
                    amended_deadlines.update(dates[-1:] if DATE_CHANGE.search(line) else dates)
                else:
                    reported_deadlines.update(dates)
                for value in dates:
                    document_deadline_dates.setdefault(document_id, []).append((value, raw))
            match = LABEL.match(line)
            if match:
                category = match[2].casefold()
                preferred = category.startswith(PREFERRED)
                conditions.append(
                    Condition(
                        document_id,
                        raw,
                        "preferred" if preferred else "required",
                        None if match[1] else section,
                    )
                )
            elif level and line and raw.lstrip().startswith(("-", "*", "•")):
                preferred = level[2].casefold().startswith(PREFERRED)
                conditions.append(
                    Condition(
                        document_id,
                        raw,
                        "preferred" if preferred else "required",
                        None if level[1] else section,
                    )
                )
            elif PREFERRED_TAIL.search(line):
                conditions.append(Condition(document_id, raw, "preferred", section))
            elif QUALIFIED.search(line) and MANDATORY_TAIL.search(line):
                conditions.append(Condition(document_id, raw, "required", section))
    if closed and result.deadline.status != "closed":
        issues.append("공식 자료에 모집 종료 표시가 있습니다.")
    elif result.deadline.status == "closed" and not closed:
        issues.append("모집 종료를 뒷받침할 명시적인 공식 상태가 없습니다.")
    if result.deadline.status == "rolling" and not rolling:
        issues.append("상시 모집을 뒷받침할 명시적인 공식 상태가 없습니다.")
    current_dates = amended_deadlines or reported_deadlines
    if result.deadline.status == "scheduled" and (
        len(current_dates) > 1 or (current_dates and result.deadline.date not in current_dates)
    ):
        issues.append("현행 공식 자료의 모집 마감일과 일치하지 않거나 날짜가 상충합니다.")

    same_document_deadline_ambiguity = [
        document_id
        for document_id in document_deadline_dates.keys() & document_rolling_quotes.keys()
        if document_deadline_dates[document_id]
    ]
    if same_document_deadline_ambiguity:
        if result.status != "uncertain" or not result.uncertainties:
            issues.append(
                "한 현행 문서의 고정 마감일과 상시 모집 문구를 함께 불확실성으로 남기세요."
            )
        elif not any(re.search(r"마감|기한|상시|모집", item) for item in result.uncertainties):
            issues.append("불확실성에 동일 문서의 마감·모집 상태 차이를 설명하세요.")
        if result.deadline.status != "unknown":
            issues.append(
                "한 현행 문서의 고정 마감일과 상시 모집 문구가 함께 있어 마감 상태는 unknown이어야 합니다."
            )
        for document_id in same_document_deadline_ambiguity:
            evidence = [
                item for item in result.deadline.evidence if item.document_id == document_id
            ]
            has_date_quote = any(
                DATE_TOKEN.search(item.quote) and not ROLLING.search(item.quote)
                for item in evidence
            )
            has_rolling_quote = any(
                ROLLING.search(item.quote) and not DATE_TOKEN.search(item.quote)
                for item in evidence
            )
            if not has_date_quote or not has_rolling_quote:
                issues.append(
                    "동일 문서의 날짜와 상시 모집 근거를 각각 별도의 연속 원문 인용으로 남기세요."
                )

    for role in result.roles:
        evidence = role.unrestricted_evidence
        if evidence and (
            result.common_required
            or role.required
            or not any(
                (evidence.document_id, content(evidence.quote), scope) in unrestricted
                for scope in (None, role.role_id)
            )
        ):
            issues.append(f"{role.role_id}: 지원 자격 제한이 없다는 현행 전체 근거를 확인하세요.")

    for claim, level, scope in claims:
        matched_nonmandatory_kinds = {
            saved_kind
            for item in claim.evidence
            for (saved_document_id, line), saved_kind in nonmandatory_lines.items()
            if saved_document_id == item.document_id
            and (
                content(item.quote) == line
                or content(item.quote) in line
                or line in content(item.quote)
            )
        }
        soft_requirement = level == "required" and (
            "duty" in matched_nonmandatory_kinds
            or (
                "soft" in matched_nonmandatory_kinds
                and any(not EXPLICIT_MANDATORY.search(item.quote) for item in claim.evidence)
            )
        )
        if soft_requirement:
            issues.append(
                f"{claim.requirement_id}: 일반 인재상·업무 설명만으로 필수 자격을 만들지 마세요."
            )
        if not any(clause(item.quote) == clause(claim.text) for item in claim.evidence):
            issues.append(f"{claim.requirement_id}: 요구 조건을 빠짐없이 원문 그대로 기록하세요.")
        for condition in conditions:
            if not any(
                item.document_id == condition.document
                and clause(item.quote) in clause(condition.line)
                for item in claim.evidence
            ):
                continue
            applies = condition.scope
            # A document without a role section may govern a single role or the whole posting.
            wrong_scope = applies is not None and scope != applies
            if applies is None and len(result.roles) > 1 and scope is not None:
                wrong_scope = True
            if (
                wrong_scope
                or level != condition.level
                or clause(claim.text) != clause(condition.line)
            ):
                issues.append(f"{condition.document}: {condition.line.strip()}")
    for condition in conditions:
        if condition.level != "required":
            continue
        if not any(
            level == "required"
            and (scope == condition.scope or (condition.scope is None and len(result.roles) == 1))
            and clause(claim.text) == clause(condition.line)
            and any(item.document_id == condition.document for item in claim.evidence)
            for claim, level, scope in claims
        ):
            issues.append(f"{condition.document}: 누락 또는 범위 불일치: {condition.line.strip()}")
    return list(dict.fromkeys(issues))
