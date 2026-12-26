import asyncio
import json
import re
import socket
import ssl
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Literal, Protocol
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from pydantic import BaseModel, Field, HttpUrl

from app.config import SERVICE_ROOT, Settings
from app.paid_access import PaidAccessError, active_paid_access, count, require_paid_access
from app.repositories.fixture import FixtureRepository
from app.schemas.job import SourceRedirect
from app.schemas.workspace import PostingInput, WorkspaceDocument


class Hit(BaseModel):
    url: str
    title: str
    snippet: str = ""
    published_date: date | None = None
    linked_from_url: str | None = None


class PublisherIdentity(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    url: HttpUrl
    source: Literal["json-ld-organization", "site-metadata"]


class Capture(BaseModel):
    status: Literal["ok", "no_text", "source_failure", "listing", "unsupported"]
    posting: PostingInput | None = None
    links: list[Hit] = Field(default_factory=list, max_length=8)
    requested_url: str | None = None
    redirects: list[SourceRedirect] = Field(default_factory=list, max_length=4)
    publisher_identity: PublisherIdentity | None = None
    fixture_id: str | None = None
    error_code: str | None = None
    error_scope: Literal["source", "runtime"] | None = None
    method: Literal["html", "tavily_rendered"] | None = None
    initial_status: Literal["no_text"] | None = None
    retrieved_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class SearchProvider(Protocol):
    async def search(
        self,
        query: str,
        limit: int,
        *,
        include_domains: list[str] | None = None,
        exclude_domains: list[str] | None = None,
    ) -> list[Hit]: ...

    async def fetch(self, hit: Hit) -> Capture: ...


class SourceError(Exception):
    pass


def normalize_source_domains(
    include_domains: list[str] | None, exclude_domains: list[str] | None
) -> tuple[list[str], list[str]]:
    def normalize(values: list[str] | None, name: str) -> list[str]:
        result = set()
        for value in values or []:
            raw = value.strip().casefold().rstrip(".")
            domain = raw
            if not domain or any(char in domain for char in "/?#:@*"):
                raise ValueError(f"invalid_{name}_domain")
            try:
                domain = domain.encode("idna").decode("ascii")
            except UnicodeError:
                raise ValueError(f"invalid_{name}_domain") from None
            labels = domain.split(".")
            if (
                len(domain) > 253
                or len(labels) < 2
                or any(
                    len(label) > 63
                    or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                    for label in labels
                )
            ):
                raise ValueError(f"invalid_{name}_domain")
            result.add(domain)
        if len(result) > 10:
            raise ValueError(f"too_many_{name}_domains")
        return sorted(result)

    includes = normalize(include_domains, "included")
    excludes = normalize(exclude_domains, "excluded")

    def base(rule: str) -> str:
        return rule

    def matches(domain: str, rule: str) -> bool:
        target = base(rule)
        return domain == target or domain.endswith(f".{target}")

    if any(
        matches(base(included), excluded) or matches(base(excluded), included)
        for included in includes
        for excluded in excludes
    ):
        raise ValueError("overlapping_source_domains")
    return includes, excludes


def runtime_fetch_error(error_code: str | None) -> bool:
    code = (error_code or "").casefold()
    return code.startswith("gateway_") or code in {
        "network_permission_denied",
        "network_error",
        "configuration_error",
        "capture_error",
    }


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


async def request_json(endpoint: str, payload: dict, headers: dict, *, timeout: float = 15) -> dict:
    def send():
        request = Request(
            endpoint, json.dumps(payload).encode(), {"Content-Type": "application/json", **headers}
        )
        try:
            handlers = (
                [NoRedirect()]
                if endpoint.startswith("https://")
                else [NoRedirect(), ProxyHandler({})]
            )
            with build_opener(*handlers).open(request, timeout=timeout) as response:
                raw = response.read(1_000_001)
            if len(raw) > 1_000_000:
                raise SourceError("response_limit")
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise SourceError("invalid_response")
            return parsed
        except HTTPError as exc:
            raise SourceError(f"http_{exc.code}") from None
        except TimeoutError:
            raise SourceError("timeout") from None
        except URLError as exc:
            reason = exc.reason
            code = getattr(reason, "code", None)
            number = getattr(reason, "errno", None)
            if isinstance(reason, TimeoutError) or code == "ETIMEDOUT":
                failure = "timeout"
            elif isinstance(reason, socket.gaierror) or code in {"ENOTFOUND", "EAI_AGAIN"}:
                failure = "dns_error"
            elif isinstance(reason, ssl.SSLError) or (
                isinstance(code, str) and code.startswith(("ERR_TLS", "ERR_SSL"))
            ):
                failure = "tls_error"
            elif (
                isinstance(reason, PermissionError)
                or number in {13, 1}
                or code
                in {
                    "EACCES",
                    "EPERM",
                }
            ):
                failure = "network_permission_denied"
            else:
                failure = "network_error"
            raise SourceError(failure) from None
        except (ValueError, json.JSONDecodeError):
            raise SourceError("invalid_response") from None

    return await asyncio.to_thread(send)


class TavilyProvider:
    def __init__(self, settings: Settings, *, collector: bool = False):
        self.settings = settings
        self.collector = collector

    @property
    def depth(self) -> Literal["basic", "advanced"]:
        return self.settings.collector_search_depth if self.collector else "basic"

    async def search(
        self,
        query: str,
        limit: int,
        *,
        include_domains: list[str] | None = None,
        exclude_domains: list[str] | None = None,
    ) -> list[Hit]:
        includes, excludes = normalize_source_domains(include_domains, exclude_domains)
        access = require_paid_access()
        async with access.serial:
            number = access.begin("tavily")
            try:
                response = await request_json(
                    "https://api.tavily.com/search",
                    {
                        "query": query,
                        "search_depth": self.depth,
                        "max_results": limit,
                        "include_answer": False,
                        "include_raw_content": False,
                        "include_published_date": True,
                        "include_usage": True,
                        "auto_parameters": False,
                        **(
                            {"time_range": self.settings.collector_time_range}
                            if self.collector and self.settings.collector_time_range and number < 3
                            else {}
                        ),
                        **({"include_domains": includes} if includes else {}),
                        **({"exclude_domains": excludes} if excludes else {}),
                    },
                    {"Authorization": f"Bearer {self.settings.tavily_api_key.get_secret_value()}"},
                )
            except SourceError as exc:
                access.fail(f"tavily_{exc}")
                raise PaidAccessError(access.failed) from None
            usage = response.get("usage") or {}
            credits = count(usage.get("credits"))
            access.tavily_credits.append(credits)
            access.write(
                {
                    "event": "response",
                    "provider": "tavily",
                    "number": number,
                    "request_id": response.get("request_id"),
                    "credits": credits,
                    "depth": self.depth,
                }
            )
            if credits is not None and credits > (2 if self.depth == "advanced" else 1):
                access.fail("tavily_credit_policy_exceeded")
                raise PaidAccessError(access.failed)
            if not isinstance(response.get("results"), list):
                access.fail("tavily_invalid_response")
                raise PaidAccessError(access.failed)
        hits = []
        for row in response.get("results", [])[:limit]:
            if isinstance(row, dict) and isinstance(row.get("url"), str):
                published = None
                if isinstance(row.get("published_date"), str):
                    try:
                        published = date.fromisoformat(row["published_date"][:10])
                    except ValueError:
                        pass
                hits.append(
                    Hit(
                        url=row["url"][:2048],
                        title=str(row.get("title", ""))[:240],
                        snippet=str(row.get("content", "")),
                        published_date=published,
                    )
                )
        return hits

    async def fetch(self, hit: Hit) -> Capture:
        try:
            reply = await request_json(
                f"http://127.0.0.1:{self.settings.route_search_fetch_port}/api/agent-demo/search-source",
                {"url": hit.url},
                {"X-Route-Demo-Token": self.settings.route_agent_demo_token.get_secret_value()},
                timeout=30,
            )
        except SourceError as error:
            return Capture(
                status="source_failure", error_code=f"gateway_{error}", error_scope="runtime"
            )
        try:
            capture = Capture.model_validate(reply)
        except (ValueError, TypeError):
            return Capture(
                status="source_failure",
                error_code="gateway_invalid_response",
                error_scope="runtime",
            )
        if capture.status == "source_failure":
            capture.error_scope = "runtime" if runtime_fetch_error(capture.error_code) else "source"
        if self.collector and self._can_render(capture):
            return await self._render(capture)
        return capture

    def _can_render(self, capture: Capture) -> bool:
        access = active_paid_access.get()
        if (
            not access
            or not self.settings.tavily_api_key
            or access.extract_calls >= self.settings.collector_extract_limit
            or capture.status != "no_text"
            or capture.error_code
            or not capture.posting
            or not capture.posting.source_url
        ):
            return False
        url = capture.posting.source_url
        return (
            url.scheme == "https"
            and url.port == 443
            and any(
                _matches_domain(url.host or "", root.strip().lower())
                for root in self.settings.search_official_domains.split(",")
                if root.strip()
            )
        )

    async def _render(self, capture: Capture) -> Capture:
        assert capture.posting and capture.posting.source_url
        url = str(capture.posting.source_url)
        access = require_paid_access()
        async with access.serial:
            if access.extract_calls >= self.settings.collector_extract_limit:
                return capture
            number = access.begin("tavily_extract")
            try:
                reply = await request_json(
                    "https://api.tavily.com/extract",
                    {
                        "urls": [url],
                        "extract_depth": "advanced",
                        "format": "text",
                        "timeout": 12,
                        "include_usage": True,
                    },
                    {"Authorization": f"Bearer {self.settings.tavily_api_key.get_secret_value()}"},
                    timeout=16,
                )
            except SourceError as exc:
                access.fail(f"tavily_extract_{exc}")
                raise PaidAccessError(access.failed) from None
            credits = count((reply.get("usage") or {}).get("credits"))
            access.extract_credits.append(credits)
            access.write(
                {
                    "event": "response",
                    "provider": "tavily_extract",
                    "number": number,
                    "credits": credits,
                    "request_id": reply.get("request_id"),
                }
            )
            if credits is None or credits > 2:
                access.fail("tavily_extract_usage_unavailable_or_exceeded")
                raise PaidAccessError(access.failed)
        result = next(
            (
                row
                for row in reply.get("results") or []
                if isinstance(row, dict) and row.get("url") == url
            ),
            {},
        )
        text = result.get("raw_content")
        error_code = extracted_body_error(text)
        if error_code:
            return capture.model_copy(update={"error_code": error_code})
        assert isinstance(text, str)
        document = WorkspaceDocument(origin="public_excerpt", url=url, text=text)
        posting = capture.posting.model_copy(update={"documents": [document]})
        return capture.model_copy(
            update={
                "status": "ok",
                "posting": posting,
                "method": "tavily_rendered",
                "initial_status": "no_text",
            }
        )


def extracted_body_error(text: object) -> str | None:
    if not isinstance(text, str) or not text.strip():
        return "EXTRACT_BODY_EMPTY"
    body = text.strip()
    if len(body) < 250:
        return "EXTRACT_BODY_TOO_SHORT"
    if len(body) > 40_000:
        return "EXTRACT_BODY_TOO_LONG"
    has_qualifications = (
        bool(
            re.search(
                r"\uC9C0\uC6D0\s*\uC790\uACA9|\uC790\uACA9\s*(?:\uC870\uAC74|\uC694\uAC74)|qualifications|\uC774\uB7F0\s*\uBD84|\uD544\uC218\s*\uC870\uAC74",
                body,
                re.I,
            )
        )
        or len(
            re.findall(
                r"(?:\uD574\s*\uBCF4\uC2E0|\uC774\uD574\uD558\uC2DC\uB294|\uAC00\uB2A5\uD558\uC2E0|\uACBD\uD5D8\uC774\s*\uC788\uB294)\s*\uBD84",
                body,
                re.I,
            )
        )
        >= 2
    )
    has_responsibilities = bool(
        re.search(
            r"\uB2F4\uB2F9\s*\uC5C5\uBB34|responsibilities|\uC8FC\uC694\s*\uC5C5\uBB34|\uC774\uB7F0\s*\uC77C\uC744|\uD568\uAED8\s*\uD560\s*\uC5C5\uBB34|\uC5C5\uBB34\s*(?:\uACFC\uC815|\uC5D0\uC11C|\uB0B4\uC6A9)|\uC77C\uC744\s*\uCC3E\uACE0",
            body,
            re.I,
        )
    )
    return None if has_qualifications and has_responsibilities else "EXTRACT_JD_SECTIONS_MISSING"


def host(url: str) -> str:
    try:
        return urlsplit(url).hostname or ""
    except ValueError:
        return ""


def _matches_domain(value: str, rule: str) -> bool:
    return value == rule or value.endswith(f".{rule}")


class CorpusProvider:
    def __init__(self, path: Path = SERVICE_ROOT / "evaluation" / "search_corpus.json"):
        self.rows = json.loads(path.read_text(encoding="utf-8"))
        self.by_url = {row["url"]: row for row in self.rows}

    def hit(self, row: dict) -> Hit:
        return Hit(url=row["url"], title=row["title"], snippet=row.get("snippet", ""))

    async def search(
        self,
        query: str,
        limit: int,
        *,
        include_domains: list[str] | None = None,
        exclude_domains: list[str] | None = None,
    ) -> list[Hit]:
        includes, excludes = normalize_source_domains(include_domains, exclude_domains)
        terms = query.casefold().split()
        sites = [term[5:] for term in terms if term.startswith("site:")]
        words = {word for word in terms if not word.startswith("site:")}
        ranked = []
        for row in self.rows:
            candidate_host = host(row["url"])
            if (
                not row.get("index", True)
                or (sites and candidate_host not in sites)
                or (
                    includes and not any(_matches_domain(candidate_host, rule) for rule in includes)
                )
                or any(_matches_domain(candidate_host, rule) for rule in excludes)
            ):
                continue
            score = len(words.intersection(row["terms"]))
            if score or (sites and not words):
                ranked.append((score, row))
        return [self.hit(row) for _, row in sorted(ranked, key=lambda entry: -entry[0])[:limit]]

    async def fetch(self, hit: Hit) -> Capture:
        row = self.by_url[hit.url]
        text = row.get("text")
        if row.get("fixture") and not text and row.get("status", "ok") == "ok":
            repository = FixtureRepository()
            job = repository.read_job_candidate(row["fixture"])
            text = repository.read_original_jd(job.document_id).content
        posting = PostingInput(
            source_url=hit.url,
            company=row.get("company", "ROUTE 가상 채용"),
            title=hit.title,
            documents=[
                {"kind": "official_jd", "origin": "user_official_jd", "url": hit.url, "text": text}
            ]
            if text
            else [],
        )
        return Capture(
            status=row.get("status", "ok"),
            posting=posting,
            fixture_id=row.get("fixture"),
            links=[self.hit(self.by_url[url]) for url in row.get("links", [])],
        )
