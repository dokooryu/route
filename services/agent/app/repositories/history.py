import sqlite3
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

from pydantic import BaseModel, TypeAdapter

from app.schemas.event import AssessmentResponse


class RunRecord(BaseModel):
    recorded_at: datetime
    job_fingerprint: str | None = None
    profile_fingerprint: str | None = None
    effective_revision: str | None = None
    response: AssessmentResponse


class RunHistory:
    """A scoped run ledger backed by local SQLite."""

    def __init__(self, path: Path | None, scope: str = "evaluation"):
        self.legacy = path.with_suffix(".json") if path else None
        self.path = (
            path.with_suffix(".sqlite3") if path and path.suffix.lower() == ".json" else path
        )
        self.scope = scope
        self.memory = sqlite3.connect(":memory:", check_same_thread=False) if path is None else None
        self.ready = False

    @contextmanager
    def connect(self):
        db = self.memory
        if db is None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(self.path, timeout=5)
        try:
            if not self.ready:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS runs ("
                    "seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, run_id TEXT NOT NULL,"
                    "payload TEXT NOT NULL, UNIQUE(scope, run_id))"
                )
                if self.legacy and self.legacy.is_file() and self.scope == "evaluation":
                    records = TypeAdapter(list[RunRecord]).validate_json(self.legacy.read_bytes())
                    with db:
                        db.executemany(
                            "INSERT OR IGNORE INTO runs(scope, run_id, payload) VALUES (?,?,?)",
                            (
                                (self.scope, str(item.response.run_id), self.encode(item))
                                for item in records
                            ),
                        )
                self.ready = True
            yield db
        finally:
            if self.memory is None:
                db.close()

    @staticmethod
    def encode(record: RunRecord) -> str:
        return record.model_dump_json(exclude_computed_fields=True)

    def records(self) -> list[RunRecord]:
        with self.connect() as db:
            rows = db.execute(
                "SELECT payload FROM runs WHERE scope = ? ORDER BY seq", (self.scope,)
            )
            return [RunRecord.model_validate_json(raw) for (raw,) in rows]

    def find(self, run_id: UUID) -> RunRecord | None:
        with self.connect() as db:
            row = db.execute(
                "SELECT payload FROM runs WHERE scope = ? AND run_id = ?", (self.scope, str(run_id))
            ).fetchone()
        return RunRecord.model_validate_json(row[0]) if row else None

    def append(self, record: RunRecord) -> None:
        with self.connect() as db, db:
            self.insert(db, record)

    def insert(self, db: sqlite3.Connection, record: RunRecord) -> None:
        db.execute(
            "INSERT INTO runs(scope, run_id, payload) VALUES (?,?,?)",
            (self.scope, str(record.response.run_id), self.encode(record)),
        )

    def successful(self):
        return (
            record
            for record in reversed(self.records())
            if record.response.status == "succeeded"
            and record.response.decision.reason_code != "DUPLICATE_EVENT"
        )

    def cached_verification(self, fingerprint: str, ttl_seconds: int) -> RunRecord | None:
        if not ttl_seconds:
            return None
        return next(
            (
                record
                for record in self.successful()
                if record.job_fingerprint == fingerprint
                and record.response.verification
                and record.response.verification.status == "verified"
                and record.response.verification.deadline.status != "unknown"
                and not record.response.verification_reused
                and (datetime.now(UTC) - record.recorded_at).total_seconds() <= ttl_seconds
            ),
            None,
        )
