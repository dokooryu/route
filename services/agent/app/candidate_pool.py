"""Provider-neutral candidate records for live and saved Broad Search runs.

This module only normalizes saved discovery data. It does not verify publishers,
recommend jobs, or trigger external actions.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qs, urlsplit
from uuid import NAMESPACE_URL, uuid5

from pydantic import BaseModel, ConfigDict

from app.repositories.approval import source_key


def web_key(url: str) -> str | None:
    try:
        parsed = urlsplit(url)
        if (
            parsed.scheme in {"http", "https"}
            and parsed.hostname
            and not (parsed.username or parsed.password)
        ):
            return source_key(parsed._replace(netloc=parsed.netloc.lower()).geturl())
    except ValueError:
        pass
    return None


class PoolCandidate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    source_provider: str
    source_query: str
    source_rank: int | None = None
    snippet: str = ""
    source_url: str
    canonical_url: str
    company: str | None = None
    title: str | None = None
    posting_id: str | None = None
    published_date: str | None = None
    published_date_evidence: str | None = None
    deadline_date: str | None = None
    deadline_evidence: str | None = None
    recruitment_status_signal: str = "unknown"
    status_evidence: str | None = None
    body_status: str = "not_sampled"
    body_characters: int = 0
    body_method: str | None = None
    capture_error: str | None = None
    role_match: bool | None = None
    official_source_status: Literal["confirmed", "unverified", "not_evaluated"] = "not_evaluated"
    exact_url_group: str
    probable_posting_group: str | None = None
    outcome: Literal["candidate", "excluded_explicitly_closed", "listing", "unavailable"] = (
        "candidate"
    )


def _probable_key(company: str | None, title: str | None) -> str | None:
    if not company or not title:
        return None
    value = f"{company} {title}".casefold()
    value = re.sub(r"[^a-z0-9가-힣]+", "", value)
    return value if len(value) >= 8 else None


def posting_identifier(url: str) -> str | None:
    parts = urlsplit(url)
    for key, values in parse_qs(parts.query).items():
        if key.casefold() in {"rec_idx", "job", "job_id", "posting_id", "notice_id"} and values:
            return f"{parts.hostname}:{key.casefold()}:{values[0]}"
    match = re.search(
        r"(?:/jobs?/|/job_posting/|/wd/|/positions?/)([a-z0-9-]{5,80})(?:/|$)", parts.path, re.I
    )
    return f"{parts.hostname}:path:{match.group(1)}" if match else None


def normalize_candidates(records: list[dict[str, Any]]) -> list[PoolCandidate]:
    output = []
    for index, row in enumerate(records, 1):
        url = str(row.get("url") or "").strip()
        key = web_key(url)
        if key is None:
            continue
        key = web_key(str(row.get("canonical_url") or "")) or key
        company = row.get("company_name") or row.get("page_company")
        title = row.get("job_title") or row.get("page_title") or row.get("title")
        probable = _probable_key(company, title)
        status = row.get("body_capture_status") or "not_sampled"
        signal = row.get("recruitment_status_signal") or "unknown"
        outcome = (
            "listing"
            if status == "listing"
            else "unavailable"
            if status in {"source_failure", "no_text", "unsupported"}
            else "excluded_explicitly_closed"
            if signal in {"explicit_closed_claim", "past_deadline_evidence"}
            and row.get("official_source_status") != "unverified"
            else "candidate"
        )
        output.append(
            PoolCandidate(
                id=row.get("candidate_id") or f"pool-{index}",
                source_provider=str(row.get("provider") or "unknown"),
                source_query=str(row.get("query") or ""),
                source_rank=row.get("rank"),
                snippet=str(row.get("snippet") or "")[:850],
                source_url=url,
                canonical_url=key,
                company=company,
                title=title,
                posting_id=posting_identifier(key),
                published_date=row.get("published_date"),
                published_date_evidence=row.get("published_date_source"),
                deadline_date=row.get("deadline_date"),
                deadline_evidence=row.get("deadline_evidence"),
                recruitment_status_signal=signal,
                status_evidence=row.get("status_evidence"),
                body_status=status,
                body_characters=int(row.get("body_characters") or 0),
                body_method=row.get("body_method"),
                capture_error=row.get("capture_error"),
                role_match=row.get("role_match"),
                official_source_status=row.get("official_source_status") or "not_evaluated",
                exact_url_group=f"url-{uuid5(NAMESPACE_URL, key).hex[:12]}",
                probable_posting_group=f"posting-{uuid5(NAMESPACE_URL, probable).hex[:12]}"
                if probable
                else None,
                outcome=outcome,
            )
        )
    return output


def load_saved_candidates(path: Path) -> list[PoolCandidate]:
    """Load candidate_assessment.jsonl while keeping exact and probable groups separate."""
    records: list[dict[str, Any]] = []
    for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            records.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid candidate JSON on line {line_number}") from exc

    return normalize_candidates(records)


def save_candidate_pool(candidates: list[PoolCandidate], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as stream:
        for candidate in candidates:
            stream.write(candidate.model_dump_json() + "\n")


def pool_summary(candidates: list[PoolCandidate]) -> dict[str, int]:
    bodies = [item for item in candidates if item.body_status == "ok" and item.body_characters]
    def identities(items):
        return {
            item.probable_posting_group or item.posting_id or item.exact_url_group for item in items
        }
    return {
        "source_rows": len(candidates),
        "exact_url_groups": len({item.exact_url_group for item in candidates}),
        "probable_posting_groups": len(
            {item.probable_posting_group for item in candidates if item.probable_posting_group}
        ),
        "body_acquired": sum(item.body_status == "ok" for item in candidates),
        "explicitly_closed_or_past_deadline": sum(
            item.outcome == "excluded_explicitly_closed" for item in candidates
        ),
        "official_source_confirmed": sum(
            item.official_source_status == "confirmed" for item in candidates
        ),
        "captures_attempted": sum(item.body_status != "not_sampled" for item in candidates),
        "identifiable_postings_with_body": len(identities(bodies)),
        "named_companies_with_body": len(
            {item.company.casefold() for item in bodies if item.company}
        ),
        "role_matches_with_body": len(identities(item for item in bodies if item.role_match)),
        "dated_open_official_matches": len(
            identities(
                item
                for item in bodies
                if item.role_match
                and item.official_source_status == "confirmed"
                and item.recruitment_status_signal == "dated_open_window"
            )
        ),
        "rolling_official_matches": len(
            identities(
                item
                for item in bodies
                if item.role_match
                and item.official_source_status == "confirmed"
                and item.recruitment_status_signal == "rolling_claim"
            )
        ),
    }
