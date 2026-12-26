"""Offline responses for the actual LangChain and Deep Agents graph."""

import json
from itertools import count

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.utils.function_calling import convert_to_openai_tool
from langchain_openai import ChatOpenAI

from app.agents.workflow import MANAGER_PROMPT, PERSONAL_PROMPT, REPAIR_PROMPT, VERIFICATION_PROMPT

ids = count()
PRIMARY = {
    1: ("service", "서비스 플랫폼 개발"),
    2: ("research", "AI 연구"),
    3: ("data", "데이터 개발"),
    5: ("vision", "비전 연구"),
    6: ("cloud", "클라우드 개발"),
    7: ("qa", "QA 개발"),
    8: ("api", "API 개발"),
    10: ("ai", "AI 연구 개발"),
}


def evidence(document_id, quote):
    return {"document_id": document_id, "quote": quote}


def claim(document_id, text):
    return {"text": text, "evidence": [evidence(document_id, text)]}


def requirement(document_id, text, requirement_id, category="education"):
    return {**claim(document_id, text), "requirement_id": requirement_id, "category": category}


def role(document_id, line, role_id, required, preferred=(), work=(), employment=None):
    return {
        **claim(document_id, line),
        "role_id": role_id,
        "required": list(required),
        "preferred": list(preferred),
        "work_conditions": list(work),
        "employment_type": employment,
    }


def verify(messages, *, fault=None):
    candidate = json.loads(next(msg.text for msg in messages if isinstance(msg, HumanMessage)))
    number = int(candidate["job_id"].split("_")[-1])
    doc = candidate["document_id"]
    calls = [
        call["name"] for msg in messages if isinstance(msg, AIMessage) for call in msg.tool_calls
    ]
    if "read_official_jd" not in calls:
        return "read_official_jd", {"document_id": doc}

    revised = doc == "phase2_08_revised"
    if (number in {6, 9} or revised) and "list_related_documents" not in calls:
        return "list_related_documents", {}
    if number == 6 and "read_attachment" not in calls:
        return "read_attachment", {"document_id": "phase2_06_attachment"}
    if number == 6 and fault == "repeat_lookup" and calls.count("read_attachment") == 1:
        return "read_attachment", {"document_id": "phase2_06_attachment"}
    if revised and "read_amendment" not in calls:
        return "read_amendment", {"document_id": "phase2_08_amendment"}
    if revised and "read_previous_version" not in calls:
        return "read_previous_version", {"document_id": "phase2_08_jd"}

    tool_errors = [
        json.loads(msg.text).get("error")
        for msg in messages
        if isinstance(msg, ToolMessage) and msg.text.startswith("{")
    ]
    if number == 9 or (number == 6 and any(error and "한도" in error for error in tool_errors)):
        return "VerificationResult", {
            "status": "uncertain",
            "roles": [],
            "common_required": [],
            "common_preferred": [],
            "deadline": {
                "status": "unknown",
                "evidence": [],
                "date": None,
                "time": None,
                "timezone": None,
            },
            "conflicts": [],
            "uncertainties": ["공식 자격 근거 부족"],
        }

    conflicts = []
    common = []
    required = [requirement(doc, "필수: 학사 이상", "degree")]
    preferred = []
    work = []
    employment = None
    if number == 1:
        required.append(
            requirement(doc, "필수: Python 기반 서비스 개발 경험", "python", "experience")
        )
        preferred.append(requirement(doc, "우대: 분산 시스템 경험", "distributed", "experience"))
        work.append(claim(doc, "근무: 재택 가능"))
        employment = claim(doc, "고용: 정규직")
    if number in {2, 5, 10}:
        required = [requirement(doc, "필수: 석사 이상", "masters")]
    if number in {2, 5}:
        preferred = [requirement(doc, "우대: Python 활용 경험", "python_bonus", "skill")]
    if number == 3:
        preferred = [requirement(doc, "우대: 석사 이상", "masters_bonus")]
    if number == 5:
        official = "필수: 석사 이상"
        conflicts.append(
            {
                "field": "학력",
                "sources": [
                    evidence("platform_summary", '"education":"학력 무관"'),
                    evidence(doc, official),
                ],
                "resolution": claim(doc, official),
            }
        )
    if number == 6:
        required = [requirement("phase2_06_attachment", "필수: 학사 이상", "degree")]
    if number == 10:
        preferred.append(requirement(doc, "우대: 머신러닝 연구 프로젝트", "ml_bonus", "experience"))
    if number == 4:
        common = [
            requirement(
                doc,
                "공통 필수: 2099년 2월까지 학사 졸업 또는 졸업 예정",
                "degree_or_graduation",
                "graduation",
            )
        ]
        roles = [
            role(doc, "## 연구", "research", [requirement(doc, "필수: 석사 이상", "masters")]),
            role(
                doc,
                "## 플랫폼",
                "platform",
                [requirement(doc, "필수: Python 기반 서비스 개발 경험", "python", "experience")],
            ),
        ]
    else:
        role_id, name = PRIMARY[number]
        roles = [role(doc, "# " + name, role_id, required, preferred, work, employment)]
    if fault in {"missing_requirements", "explicit_unrestricted", "partial_unrestricted"}:
        roles[0]["required"] = []
        if fault != "missing_requirements":
            text = "지원 자격 제한 없음" if fault == "explicit_unrestricted" else "학력 무관"
            roles[0]["unrestricted_evidence"] = evidence(doc, text)
    deadline = "2099-03-31"
    date_evidence = evidence(doc, "마감: 2099-03-31 18:00 KST")
    if revised:
        deadline = "2099-04-07"
        amendment = "기존 2099-03-31에서 2099-04-07 18:00 KST로 연장합니다."
        date_evidence = evidence("phase2_08_amendment", amendment)
        conflicts.append(
            {
                "field": "마감",
                "sources": [evidence("phase2_08_jd", "마감: 2099-03-31 18:00 KST"), date_evidence],
                "resolution": claim("phase2_08_amendment", amendment),
            }
        )
    if fault == "forged_evidence":
        roles[0]["evidence"][0]["quote"] = "이 문구는 읽은 원문에 없습니다."
    if fault == "invented_deadline":
        deadline = "2099-04-14"
    if fault == "invalid_verification_output":
        roles[0].pop("work_conditions")
    if fault in {"semantic_repair", "semantic_unresolved"}:
        roles[0]["required"][0]["text"] = "필수: 박사 이상"
    return "VerificationResult", {
        "status": "uncertain"
        if fault in {"uncertain_with_roles", "uncertain_with_unknown_qualification"}
        else "verified",
        "roles": roles,
        "common_required": common,
        "common_preferred": [],
        "deadline": {
            "status": "scheduled",
            "date": deadline,
            "time": "18:00",
            "timezone": "Asia/Seoul",
            "evidence": [date_evidence],
        },
        "conflicts": conflicts,
        "uncertainties": [],
    }


def personalize(messages, *, fault=None):
    human = next(msg.text for msg in messages if isinstance(msg, HumanMessage))
    verified, profile = human.removeprefix("VERIFICATION\n").split("\nUSER_PROFILE\n")
    verified, profile = json.loads(verified), json.loads(profile)
    roles = []
    for job_role in verified["roles"]:
        matches = []
        for item in [*verified["common_required"], *job_role["required"]]:
            requirement_id = item["requirement_id"]
            if requirement_id == "masters":
                met = "석사" in (profile.get("education") or "")
            elif requirement_id == "degree_or_graduation":
                met = profile.get("expected_graduation") == "2099-02"
            else:
                met = bool(profile.get("education")) and (
                    requirement_id != "python" or "Python" in profile["skills"]
                )
            status = "met" if met else "unmet"
            if fault in {"unknown_qualification", "uncertain_with_unknown_qualification"}:
                status = "unknown"
            reference = (
                {"field": "expected_graduation", "index": None}
                if requirement_id == "degree_or_graduation"
                else {"field": "experience", "index": 0}
                if requirement_id == "python"
                else {"field": "education", "index": None}
            )
            if fault == "invalid_profile_reference":
                reference = {"field": "experience", "index": 99}
            matches.append(
                {
                    "requirement_id": requirement_id,
                    "status": status,
                    "reason": "프로필의 학력·경험 항목 확인",
                    "profile_references": [reference],
                }
            )
        if fault == "omit_qualification":
            matches = []

        def fit(field):
            return {
                "rating": "high",
                "reason": "테스트 프로필 평가",
                "profile_references": [{"field": field, "index": 0}],
            }

        roles.append(
            {
                "role_id": job_role["role_id"],
                "qualifications": matches,
                "capability_fit": fit("skills"),
                "preference_fit": fit("preferred_roles"),
                "career_value": fit("career_goals"),
                "requirements_unrestricted": fault == "missing_requirements",
            }
        )
    if fault == "invalid_personal_output":
        return "PersonalizationResult", {"roles": "invalid"}
    return "PersonalizationResult", {"roles": roles}


def manage(messages, *, fault=None):
    event = json.loads(next(msg.text for msg in messages if isinstance(msg, HumanMessage)))
    if fault == "skip_delegation":
        return "DecisionProposal", {
            "action": "recommend",
            "role_ids": ["service"],
            "reason": "근거 없는 추천",
        }
    tools = {msg.name: json.loads(msg.text) for msg in messages if isinstance(msg, ToolMessage)}
    tasks = [
        json.loads(msg.text)
        for msg in messages
        if isinstance(msg, ToolMessage) and msg.name == "task"
    ]
    verified = event["verification_reused"] or any(
        task.get("verification") in {"verified", "uncertain"} and task.get("roles_available")
        for task in tasks
    )
    provisional_roles = any(
        task.get("verification") == "uncertain"
        and task.get("provisional")
        and task.get("roles_available")
        for task in tasks
    )
    if not any("verification" in task for task in tasks) and not event["verification_reused"]:
        return "task", {"description": "공고 사실 검증", "subagent_type": "verification"}
    if (verified or provisional_roles) and not any("roles" in task for task in tasks):
        return "task", {"description": "사용자별 평가", "subagent_type": "personal"}
    if (
        event["previous_available"]
        and "read_previous_decision" not in tools
        and fault != "skip_history"
    ):
        return "read_previous_decision", {}
    roles = next((task["roles"] for task in tasks if "roles" in task), [])
    eligible = [role["role_id"] for role in roles if role["eligibility"] == "eligible"]
    if fault == "invalid_proposal":
        return "DecisionProposal", {
            "action": "recommend",
            "role_ids": ["unverified"],
            "reason": "예외 검증",
        }
    action = (
        "update"
        if event["calendar_registered"] or (event["previous_available"] and fault == "skip_history")
        else "recommend"
    )
    if not eligible:
        action = (
            "hold"
            if not roles or any(role["eligibility"] == "unknown" for role in roles)
            else "silence"
        )
    return "DecisionProposal", {
        "action": action,
        "role_ids": eligible,
        "reason": "검증된 근거와 사용자 평가를 비교했습니다.",
    }


def install_model(monkeypatch, *, fault=None):
    bind_tools = ChatOpenAI.bind_tools
    allowed = {
        "task",
        "read_previous_decision",
        "DecisionProposal",
        "VerificationResult",
        "PersonalizationResult",
        "read_official_jd",
        "list_related_documents",
        "read_role_document",
        "read_attachment",
        "read_amendment",
        "read_previous_version",
    }

    def check_tools(self, tools, **kwargs):
        assert {convert_to_openai_tool(tool)["function"]["name"] for tool in tools} <= allowed
        return bind_tools(self, tools, **kwargs)

    async def generate(self, messages, **kwargs):
        prompt = next(msg.text for msg in messages if isinstance(msg, SystemMessage))
        if MANAGER_PROMPT.strip() in prompt:
            name, args = manage(messages, fault=fault)
        elif VERIFICATION_PROMPT.strip() in prompt:
            name, args = verify(messages, fault=fault)
        elif PERSONAL_PROMPT.strip() in prompt:
            name, args = personalize(messages, fault=fault)
        elif REPAIR_PROMPT.strip() in prompt:
            report = json.loads(next(msg.text for msg in messages if isinstance(msg, HumanMessage)))
            args = report["original"]
            if fault == "semantic_repair":
                item = args["roles"][0]["required"][0]
                item["text"] = item["evidence"][0]["quote"]
            name = "VerificationResult"
        else:
            raise AssertionError(prompt)
        return ChatResult(
            generations=[
                ChatGeneration(
                    message=AIMessage(
                        content="",
                        tool_calls=[{"name": name, "args": args, "id": f"call_{next(ids)}"}],
                        usage_metadata={
                            "input_tokens": 4,
                            "output_tokens": 2,
                            "total_tokens": 6,
                            "input_token_details": {"cache_read": 1},
                        },
                        response_metadata={"model_name": "offline-test-model"},
                    )
                )
            ]
        )

    monkeypatch.setattr(ChatOpenAI, "bind_tools", check_tools)
    monkeypatch.setattr(ChatOpenAI, "_agenerate", generate)
    return lambda _: ChatOpenAI(
        model="offline-test-model", api_key="offline-placeholder", use_responses_api=False
    )
