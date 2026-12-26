import hashlib
import json
from uuid import uuid4

from app.repositories.approval import source_key
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.repositories.history import RunHistory
from app.schemas.job import JobCandidate, SourceDocument, SourceReference
from app.schemas.workspace import WORKSPACE_USER, PostingInput, ProfileInput, StoredPosting


class WorkspaceRepository(FixtureRepository):
    """Private, session-scoped inputs over the unchanged public fixtures."""

    def __init__(self, root, history: RunHistory):
        super().__init__(root)
        self.history = history
        with history.connect() as db:
            self.initialize(db)

    @staticmethod
    def initialize(db) -> None:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS workspace_postings (
                seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, job_id TEXT NOT NULL,
                revision TEXT NOT NULL, url_key TEXT, metadata TEXT NOT NULL,
                UNIQUE(scope,job_id,revision)
            );
            CREATE INDEX IF NOT EXISTS workspace_posting_url
                ON workspace_postings(scope,url_key,seq);
            CREATE TABLE IF NOT EXISTS workspace_documents (
                scope TEXT NOT NULL, job_id TEXT NOT NULL, revision TEXT NOT NULL,
                document_id TEXT NOT NULL, reference TEXT NOT NULL, content TEXT NOT NULL,
                PRIMARY KEY(scope,document_id)
            );
            CREATE TABLE IF NOT EXISTS workspace_profiles (scope TEXT PRIMARY KEY, payload TEXT NOT NULL);
        """)

    @staticmethod
    def _revision(posting: PostingInput) -> str:
        material = posting.model_dump(
            mode="json",
            exclude={
                "job_id": True,
                "captured_at": True,
                "documents": {"__all__": {"retrieved_at"}},
            },
        )
        return "v_" + hashlib.sha256(json.dumps(material, sort_keys=True).encode()).hexdigest()[:24]

    def save_postings(
        self, postings: list[PostingInput], *, observed: bool = False
    ) -> list[StoredPosting]:
        scope = self.history.scope
        with self.history.connect() as db, db:
            db.execute("BEGIN IMMEDIATE")
            saved = []
            for posting in postings:
                key = source_key(str(posting.source_url)) if posting.source_url else None
                revision = self._revision(posting)
                if posting.job_id:
                    found = db.execute(
                        "SELECT job_id FROM workspace_postings WHERE scope=? AND job_id=?",
                        (scope, posting.job_id),
                    ).fetchone()
                    if not found:
                        raise FixtureNotFound("수정할 공고를 찾을 수 없습니다.")
                    matching = (
                        db.execute(
                            "SELECT job_id FROM workspace_postings WHERE scope=? AND url_key=? AND job_id<>? LIMIT 1",
                            (scope, key, posting.job_id),
                        ).fetchone()
                        if key
                        else None
                    )
                    if matching:
                        raise ValueError("같은 URL의 다른 공고가 이미 있습니다.")
                else:
                    found = (
                        db.execute(
                            "SELECT job_id FROM workspace_postings WHERE scope=? AND url_key=? ORDER BY seq DESC LIMIT 1",
                            (scope, key),
                        ).fetchone()
                        if key
                        else db.execute(
                            "SELECT job_id FROM workspace_postings WHERE scope=? AND url_key IS NULL AND revision=? LIMIT 1",
                            (scope, revision),
                        ).fetchone()
                    )
                job_id = found[0] if found else f"local_{uuid4().hex}"
                content_revision = revision
                latest = db.execute(
                    "SELECT revision, metadata FROM workspace_postings WHERE scope=? AND job_id=? "
                    "ORDER BY seq DESC LIMIT 1",
                    (scope, job_id),
                ).fetchone()
                if observed and latest:
                    latest_metadata = json.loads(latest[1])
                    if latest_metadata.get("content_revision", latest[0]) == content_revision:
                        saved.append(StoredPosting.model_validate(latest_metadata))
                        continue
                existing = db.execute(
                    "SELECT metadata FROM workspace_postings WHERE scope=? AND job_id=? AND revision=?",
                    (scope, job_id, revision),
                ).fetchone()
                if existing:
                    if latest[0] == revision:
                        saved.append(StoredPosting.model_validate_json(existing[0]))
                        continue
                    if not observed:
                        raise ValueError("이 내용은 과거 버전입니다. 기존 버전은 보존됩니다.")
                    observed_revision = f"{latest[0]}:{content_revision}".encode()
                    revision = "v_" + hashlib.sha256(observed_revision).hexdigest()[:24]
                sources = []
                for index, item in enumerate(posting.documents):
                    document_id = (
                        "d_"
                        + hashlib.sha256(f"{job_id}:{revision}:{index}".encode()).hexdigest()[:36]
                    )
                    reference = SourceReference(
                        document_id=document_id,
                        kind=item.kind,
                        title=item.title,
                        origin=item.origin,
                        url=item.url,
                        retrieved_at=item.retrieved_at or posting.captured_at,
                        revision=revision,
                    )
                    sources.append(reference)
                    db.execute(
                        "INSERT INTO workspace_documents VALUES (?,?,?,?,?,?)",
                        (
                            scope,
                            job_id,
                            revision,
                            document_id,
                            reference.model_dump_json(),
                            item.text,
                        ),
                    )
                stored = StoredPosting(
                    job_id=job_id,
                    revision=revision,
                    source_url=posting.source_url,
                    company=posting.company,
                    title=posting.title,
                    roles=posting.roles,
                    warnings=posting.warnings,
                    captured_at=posting.captured_at,
                    documents=[item.model_dump(mode="json") for item in sources],
                    has_official_document=any(item.kind == "official_jd" for item in sources),
                )
                metadata = {
                    **stored.model_dump(mode="json"),
                    "content_revision": content_revision,
                    "platform_summary": posting.platform_summary,
                    "collected_metadata": posting.collected_metadata,
                    "source_provenance": posting.source_provenance.model_dump(mode="json")
                    if posting.source_provenance
                    else None,
                }
                db.execute(
                    "INSERT INTO workspace_postings(scope,job_id,revision,url_key,metadata) VALUES(?,?,?,?,?)",
                    (scope, job_id, revision, key, json.dumps(metadata, ensure_ascii=False)),
                )
                saved.append(stored)
            return saved

    def list_postings(self) -> list[StoredPosting]:
        with self.history.connect() as db:
            return [
                StoredPosting.model_validate_json(payload)
                for (payload,) in db.execute(
                    "SELECT metadata FROM workspace_postings WHERE scope=? AND seq IN "
                    "(SELECT max(seq) FROM workspace_postings WHERE scope=? GROUP BY job_id) ORDER BY seq DESC",
                    (self.history.scope, self.history.scope),
                )
            ]

    def _metadata(self, job_id: str, revision: str | None = None) -> dict:
        with self.history.connect() as db:
            row = db.execute(
                "SELECT metadata FROM workspace_postings WHERE scope=? AND job_id=? "
                "AND (? IS NULL OR revision=?) ORDER BY seq DESC LIMIT 1",
                (self.history.scope, job_id, revision, revision),
            ).fetchone()
        if not row:
            raise FixtureNotFound("현재 시연 세션의 공고를 찾을 수 없습니다.")
        return json.loads(row[0])

    def current_revision(self, job_id: str) -> str | None:
        return self._metadata(job_id)["revision"] if job_id.startswith("local_") else None

    def inspect(self, job_id: str, revision: str | None) -> dict:
        data = self._metadata(job_id, revision)
        with self.history.connect() as db:
            versions = [
                item[0]
                for item in db.execute(
                    "SELECT revision FROM workspace_postings WHERE scope=? AND job_id=? ORDER BY seq DESC",
                    (self.history.scope, job_id),
                )
            ]
            texts = dict(
                db.execute(
                    "SELECT document_id,content FROM workspace_documents WHERE scope=? AND job_id=? AND revision=?",
                    (self.history.scope, job_id, data["revision"]),
                )
            )
        return {
            **data,
            "versions": versions,
            "documents": [
                {**item, "text": texts[item["document_id"]]} for item in data["documents"]
            ],
        }

    def read_job_candidate(self, job_id: str, revision: str | None = None) -> JobCandidate:
        if not job_id.startswith("local_"):
            return super().read_job_candidate(job_id, revision)
        data = self._metadata(job_id, revision)
        sources = [SourceReference.model_validate(item) for item in data["documents"]]
        primary = next((item for item in sources if item.kind == "official_jd"), None)
        roles = data["roles"]
        return JobCandidate(
            job_id=job_id,
            company=data["company"] or "",
            title=data["title"] or "",
            position=" · ".join(roles) or data["title"] or "",
            source_url=data["source_url"],
            collected_roles=roles,
            platform_summary=data["platform_summary"],
            collected_metadata=data["collected_metadata"],
            education=data["collected_metadata"].get("education"),
            career=data["collected_metadata"].get("career"),
            document_id=primary.document_id if primary else "missing_official_jd",
            primary_source=primary,
            related_documents=[item for item in sources if item != primary],
            source_provenance=data.get("source_provenance"),
        )

    def read_original_jd(self, document_id: str) -> SourceDocument:
        if document_id.startswith("d_"):
            with self.history.connect() as db:
                row = db.execute(
                    "SELECT content FROM workspace_documents WHERE scope=? AND document_id=?",
                    (self.history.scope, document_id),
                ).fetchone()
            if not row:
                raise FixtureNotFound("현재 시연 세션의 문서를 찾을 수 없습니다.")
            return SourceDocument(document_id=document_id, content=row[0])
        return super().read_original_jd(document_id)

    def document_stamp(self, document_id: str) -> str | None:
        if document_id.startswith("d_"):
            try:
                return hashlib.sha256(
                    self.read_original_jd(document_id).content.encode()
                ).hexdigest()
            except FixtureNotFound:
                return None
        return super().document_stamp(document_id)

    def read_profile(self) -> ProfileInput | None:
        with self.history.connect() as db:
            row = db.execute(
                "SELECT payload FROM workspace_profiles WHERE scope=?", (self.history.scope,)
            ).fetchone()
        return ProfileInput.model_validate_json(row[0]) if row else None

    def write_profile(self, profile: ProfileInput) -> bool:
        with self.history.connect() as db, db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute(
                "SELECT payload FROM workspace_profiles WHERE scope=?", (self.history.scope,)
            ).fetchone()
            raw = profile.model_dump_json()
            if previous and previous[0] == raw:
                return False
            db.execute(
                "INSERT INTO workspace_profiles VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload",
                (self.history.scope, raw),
            )
        return True

    def read_user_profile(self, user_id):
        if user_id == WORKSPACE_USER:
            return self.read_profile() or ProfileInput()
        return super().read_user_profile(user_id)
