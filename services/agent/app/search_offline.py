"""Deterministic local planner model. Every output is synthetic and uses no network."""

import json
import re
from uuid import uuid4

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI


def initial_queries(profile: dict, keywords: list[str], industries: list[str]) -> list[str]:
    preferred = profile.get("preferred_roles", [])
    skills = profile.get("skills", [])
    return list(
        dict.fromkeys(
            [
                " ".join(keywords or preferred or skills or ["AI", "개발"]),
                *preferred[:2],
                *skills[:2],
                *industries,
            ]
        )
    )


def feedback_terms(step: dict) -> list[str]:
    return list(
        dict.fromkeys(
            match.group(1).strip()
            for hit in step.get("results", [])
            if (match := re.search(r"(?:유사 직무명|관련 표현)\s*:\s*([^.!\n]+)", hit["snippet"]))
        )
    )


class OfflineSearchModel(ChatOpenAI):
    bind_tools = ChatOpenAI.bind_tools

    async def _agenerate(self, messages, **kwargs):
        results: dict[str, list] = {}
        for message in messages:
            if isinstance(message, ToolMessage) and message.name:
                try:
                    payload = json.loads(message.text)
                except ValueError:
                    continue
                results.setdefault(message.name, []).append(payload)
        name, args = next_action(results)
        return ChatResult(
            generations=[
                ChatGeneration(
                    message=AIMessage(
                        content="",
                        tool_calls=[{"name": name, "args": args, "id": uuid4().hex}],
                        usage_metadata={"input_tokens": 0, "output_tokens": 0, "total_tokens": 0},
                    )
                )
            ]
        )


def offline_model():
    return OfflineSearchModel(
        model="route-offline-search", api_key="offline-placeholder", use_responses_api=False
    )


def next_action(results: dict[str, list]) -> tuple[str, dict]:
    for tool_name in ("read_user_profile", "read_known_jobs", "read_search_history"):
        if tool_name not in results:
            return tool_name, {}
    context = results["read_user_profile"][0]
    keywords, industries = context["keywords"], context["industries"]
    education = context["profile"].get("education") or ""
    graduate = any(level in education for level in ("석사", "박사"))
    seed = initial_queries(context["profile"], keywords, industries)
    searches = [item for item in results.get("search_web", []) if "query" in item]
    if not searches:
        return "search_web", {
            "query": seed[0],
            "strategy": "KEYWORD" if keywords else "PROFILE_REVERSE",
            "source_intent": "discover public sources for the profile goal",
            "reason": "입력 키워드 또는 프로필의 직무를 확인합니다.",
            "hypothesis": "관심 기술을 적용하는 개발 직무" if not keywords else "",
        }
    latest = searches[-1]
    hits = latest["results"]
    refs = latest["result_ids"]
    aliases = feedback_terms(latest)
    queried = {item["query"].casefold() for item in searches}
    observations = results.get("inspect_search_results", [])
    if len(observations) < len(searches):
        notes = []
        if aliases:
            notes.append(
                {"signal": "Vocabulary Discovery", "note": ", ".join(aliases), "references": refs}
            )
        if not graduate and any(
            re.search(r"석사 필수|경력 우선|senior", hit["snippet"], re.I) for hit in hits
        ):
            notes.append(
                {
                    "signal": "Eligibility Mismatch",
                    "note": "자격 제한은 상세 근거에서 확인해야 합니다.",
                    "references": refs,
                }
            )
        if latest["duplicates"]:
            notes.append(
                {
                    "signal": "Duplicate",
                    "note": "이미 확인한 결과가 포함됐습니다.",
                    "references": refs,
                }
            )
        if any(item.casefold() not in queried for item in industries):
            notes.append(
                {
                    "signal": "Coverage Gap",
                    "note": "지정 산업군을 추가 확인할 수 있습니다.",
                    "references": refs,
                }
            )
        return "inspect_search_results", {"observations": notes}

    pages = results.get("fetch_job_page", [])
    candidates = [hit for step in searches for hit in step["results"]]
    candidates.extend(link for page in pages for link in page.get("links", []))
    verified = results.get("verify_job_candidate", [])
    already_read = {page.get("candidate_id") for page in pages}
    already_verified = {item.get("candidate_id") for item in verified}
    for hit in hits:
        if hit["id"] not in already_read and "원문 확인 필요" in hit["snippet"]:
            return "fetch_job_page", {"candidate_id": hit["id"]}
    for option in aliases:
        if option.casefold() not in queried:
            return "search_web", {
                "query": option,
                "strategy": "SOURCE_SWITCH"
                if latest["duplicates"]
                or any(page.get("status") == "source_failure" for page in pages)
                else "REFORMULATE",
                "source_intent": "switch source direction after observed duplication or source failure",
                "reason": "결과의 직무 표현을 후속 검색에 사용합니다.",
                "references": refs,
            }
    for page in reversed(pages):
        item = page.get("candidate_id")
        if page.get("status") == "ok" and item not in already_verified:
            return "verify_job_candidate", {"candidate_id": item}
    for hit in reversed(candidates):
        if hit["id"] not in already_read and (
            graduate or not re.search(r"석사 필수|경력 우선|senior", hit["snippet"], re.I)
        ):
            return "fetch_job_page", {"candidate_id": hit["id"]}
    for option in seed[1:]:
        if option.casefold() not in queried:
            return "search_web", {
                "query": option,
                "strategy": "EXPLORE" if option in industries else "GENERALIZE",
                "source_intent": "keep public source discovery open for uncovered areas",
                "reason": "아직 확인하지 않은 분야나 프로필 기술을 확인합니다.",
                "references": refs,
            }
    return "SearchStop", {"reason": "새로운 후보와 미확인 범위를 검토했습니다."}
