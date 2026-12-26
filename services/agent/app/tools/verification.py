from dataclasses import dataclass, field

from langchain_core.tools import BaseTool, tool

from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.schemas.assessment import ToolCall
from app.schemas.job import DocumentKind, FixtureId, JobCandidate, SourceReference

PLATFORM = SourceReference(document_id="platform_summary", kind="collected", title="수집 공고")


def document_references(job: JobCandidate) -> dict[str, SourceReference]:
    primary = job.primary_source or SourceReference(document_id=job.document_id, kind="official_jd")
    if primary.document_id != job.document_id or primary.kind != "official_jd":
        raise ValueError("공식 JD 문서 참조가 일치하지 않습니다.")
    references = {primary.document_id: primary}
    for source in job.related_documents:
        if (
            source.document_id == PLATFORM.document_id
            or source.document_id in references
            or source.kind not in {"role", "attachment", "previous_version", "amendment"}
        ):
            raise ValueError("중복되거나 허용되지 않은 공고 문서 참조입니다.")
        references[source.document_id] = source
    if primary.document_id == PLATFORM.document_id:
        raise ValueError("수집 공고 ID는 공식 JD에 사용할 수 없습니다.")
    return references


@dataclass
class DocumentLookup:
    repository: FixtureRepository
    job: JobCandidate
    budget: int
    calls: list[ToolCall]
    retries: list[str]
    references: dict[str, SourceReference] = field(init=False)
    documents: dict[str, str] = field(default_factory=dict, init=False)
    requested: set[str] = field(default_factory=set, init=False)
    used: int = field(default=0, init=False)
    listed: bool = field(default=False, init=False)

    def __post_init__(self):
        self.references = document_references(self.job)
        self.documents[PLATFORM.document_id] = self.job.model_dump_json(
            exclude={"related_documents", "primary_source"},
            exclude_none=True,
            exclude_defaults=True,
        )

    def _read(self, name: str, document_id: str, kind: DocumentKind) -> dict:
        reference = self.references.get(document_id)
        if not reference or reference.kind != kind or (kind != "official_jd" and not self.listed):
            self.calls.append(ToolCall(name=name, status="blocked"))
            return {"error": "문서 목록에서 확인한 현재 공고의 문서 ID와 도구 유형을 사용하세요."}
        if document_id in self.requested:
            self.calls.append(ToolCall(name=name, status="duplicate", source=reference))
            self.retries.append(f"{name}:duplicate:{document_id}")
            return {"error": "이미 조회를 시도했습니다. 이전 결과를 사용하세요."}
        if kind != "official_jd" and self.used >= self.budget:
            self.calls.append(ToolCall(name=name, status="limit", source=reference))
            self.retries.append(f"{name}:limit:{document_id}")
            return {"error": "추가 자료 조회 한도에 도달했습니다."}
        self.requested.add(document_id)
        self.used += kind != "official_jd"
        try:
            document = self.repository.read_original_jd(document_id)
        except (FixtureNotFound, OSError, UnicodeError):
            self.calls.append(ToolCall(name=name, status="missing", source=reference))
            self.retries.append(f"{name}:missing:{document_id}")
            return {"error": "문서에 접근할 수 없습니다. 필요한 다른 공식 자료를 확인하세요."}
        if kind != "official_jd":
            self.retries.append(f"{name}:additional_source:{document_id}")
        self.calls.append(ToolCall(name=name, status="success", source=reference))
        self.documents[document_id] = document.content
        return {"source": reference.model_dump(mode="json"), "content": document.content}

    def tools(self) -> list[BaseTool]:
        @tool
        async def read_official_jd(document_id: FixtureId) -> dict:
            """현재 수집 공고에 지정된 공식 JD 원문을 읽는다."""
            return self._read("read_official_jd", document_id, "official_jd")

        @tool
        async def list_related_documents() -> dict:
            """관련 문서의 유형, 제목, ID만 조회한다. 실제로 필요한 원문만 선택한다."""
            if self.listed or self.used >= self.budget:
                status = "duplicate" if self.listed else "limit"
                self.calls.append(ToolCall(name="list_related_documents", status=status))
                self.retries.append(f"list_related_documents:{status}")
                return {"error": "목록을 이미 받았거나 추가 자료 조회 한도에 도달했습니다."}
            self.listed = True
            self.used += 1
            self.calls.append(ToolCall(name="list_related_documents", status="success"))
            return {
                "documents": [
                    source.model_dump(mode="json")
                    for source in self.references.values()
                    if source.kind != "official_jd"
                ]
            }

        @tool
        async def read_role_document(document_id: FixtureId) -> dict:
            """조건이 직무별로 다르거나 상세 조건이 필요할 때 직무 문서를 읽는다."""
            return self._read("read_role_document", document_id, "role")

        @tool
        async def read_attachment(document_id: FixtureId) -> dict:
            """공식 JD가 위임하거나 생략한 조건을 확인하기 위해 첨부 문서를 읽는다."""
            return self._read("read_attachment", document_id, "attachment")

        @tool
        async def read_previous_version(document_id: FixtureId) -> dict:
            """시점별 차이를 확인하기 위해 이전 버전을 읽는다."""
            return self._read("read_previous_version", document_id, "previous_version")

        @tool
        async def read_amendment(document_id: FixtureId) -> dict:
            """원문과 수집 정보가 충돌하거나 정정 고지가 있을 때 수정 공지를 읽는다."""
            return self._read("read_amendment", document_id, "amendment")

        return [
            read_official_jd,
            list_related_documents,
            read_role_document,
            read_attachment,
            read_previous_version,
            read_amendment,
        ]
