import sqlite3
from datetime import UTC, datetime
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from uuid import UUID, uuid4

from app.agents.evaluation import fingerprint, job_fingerprint
from app.agents.policy import ActionHistory, final_decision, material_signature, personal_signature
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.repositories.history import RunHistory, RunRecord
from app.schemas.assessment import DecisionProposal
from app.schemas.calendar import Approval, CalendarJob, JobDraft, Transition, draft_from_assessment
from app.tools.verification import DocumentLookup


def source_key(url: str) -> str:
    source = urlsplit(url)
    pairs = [
        (key, value)
        for key, value in parse_qsl(source.query, keep_blank_values=True)
        if not key.lower().startswith("utm_") and key.lower() not in {"fbclid", "gclid"}
    ]
    pairs.sort(key=lambda item: item[0])
    return urlunsplit(
        (source.scheme, source.netloc, source.path.rstrip("/") or "/", urlencode(pairs), "")
    )


class ApprovalStore:
    def __init__(self, history: RunHistory, repository: FixtureRepository, model: str | None):
        self.history = history
        self.repository = repository
        self.model = model

    @staticmethod
    def initialize(db: sqlite3.Connection) -> None:
        db.execute(
            "CREATE TABLE IF NOT EXISTS approvals (scope TEXT, run_id TEXT, payload TEXT,"
            "PRIMARY KEY(scope,run_id))"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS calendar (scope TEXT, url_key TEXT, job_id TEXT, payload TEXT,"
            "PRIMARY KEY(scope,url_key), UNIQUE(scope,job_id))"
        )

    def append(self, record: RunRecord) -> None:
        result = record.response
        action = result.decision.action
        new_approval = None
        if (
            result.status == "succeeded"
            and result.decision.requires_approval
            and action in {"recommend", "update"}
        ):
            try:
                job = self.repository.read_job_candidate(
                    result.event.job_id, record.effective_revision
                )
                draft = draft_from_assessment(job, result)
                reason = None
            except (OSError, LookupError, ValueError):
                draft, reason = None, "공고를 ROUTE 캘린더 초안으로 변환할 수 없습니다."
            now = datetime.now(UTC)
            new_approval = Approval(
                run_id=result.run_id,
                user_id=result.event.user_id,
                job_id=result.event.job_id,
                action=action,
                role_ids=result.decision.role_ids,
                draft=draft,
                status="pending",
                transitions=[Transition(status="pending", at=now)],
                reason=reason,
            )
        with self.history.connect() as db, db:
            self.initialize(db)
            self.history.insert(db, record)
            if new_approval:
                db.execute(
                    "INSERT INTO approvals VALUES (?,?,?)",
                    (self.history.scope, str(result.run_id), new_approval.model_dump_json()),
                )

    def view(self) -> tuple[list[Approval], list[CalendarJob]]:
        with self.history.connect() as db:
            self.initialize(db)
            proposals = db.execute(
                "SELECT payload FROM approvals WHERE scope = ?", (self.history.scope,)
            )
            calendar = db.execute(
                "SELECT payload FROM calendar WHERE scope = ?", (self.history.scope,)
            )
            return (
                [Approval.model_validate_json(payload) for (payload,) in proposals],
                [CalendarJob.model_validate_json(payload) for (payload,) in calendar],
            )

    def action_history(self, job_id: str, user_id: str) -> ActionHistory:
        with self.history.connect() as db:
            self.initialize(db)
            row = db.execute(
                "SELECT payload FROM calendar WHERE scope=? AND job_id=?",
                (self.history.scope, job_id),
            ).fetchone()
            calendar_id = CalendarJob.model_validate_json(row[0]).id if row else None
            rows = db.execute(
                "SELECT a.payload, r.payload FROM approvals a JOIN runs r"
                " ON r.scope=a.scope AND r.run_id=a.run_id WHERE a.scope=?"
                " AND json_extract(a.payload,'$.job_id')=? AND json_extract(a.payload,'$.user_id')=?"
                " ORDER BY r.seq DESC",
                (self.history.scope, job_id, user_id),
            )
            registered = last_proposal = None
            for index, (payload, run) in enumerate(rows):
                proposal = Approval.model_validate_json(payload)
                if index == 0 and proposal.status in {"pending", "rejected"}:
                    last_proposal = RunRecord.model_validate_json(run).response
                if (
                    calendar_id
                    and proposal.status == "completed"
                    and proposal.calendar_job_id == calendar_id
                ):
                    registered = RunRecord.model_validate_json(run).response
                    break
                if calendar_id is None:
                    break
            return ActionHistory(registered, last_proposal)

    def respond(self, run_id: UUID, approve: bool, current_user_id: str) -> Approval | None:
        with self.history.connect() as db, db:
            self.initialize(db)
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT a.payload, r.payload, r.seq FROM approvals a JOIN runs r"
                " ON r.scope=a.scope AND r.run_id=a.run_id WHERE a.scope=? AND a.run_id=?",
                (self.history.scope, str(run_id)),
            ).fetchone()
            if row is None:
                return None
            proposal = Approval.model_validate_json(row[0])
            if proposal.user_id != current_user_id:
                return None
            if proposal.status != "pending":
                return proposal
            if approve:
                self._transition(proposal, "approved")
                record = RunRecord.model_validate_json(row[1])
                try:
                    self._validate_current(db, record, row[2], proposal)
                    self._write_calendar(db, proposal)
                except (FixtureNotFound, ValueError, OSError) as exc:
                    self._transition(proposal, "failed")
                    proposal.reason = str(exc)
                else:
                    self._transition(proposal, "completed")
            else:
                self._transition(proposal, "rejected")
                proposal.reason = "사용자가 제안을 거절했습니다."
            db.execute(
                "UPDATE approvals SET payload=? WHERE scope=? AND run_id=?",
                (proposal.model_dump_json(), self.history.scope, str(run_id)),
            )
            return proposal

    @staticmethod
    def _transition(proposal: Approval, status) -> None:
        proposal.status = status
        proposal.transitions.append(Transition(status=status, at=datetime.now(UTC)))

    def _validate_current(self, db, record: RunRecord, seq: int, proposal: Approval) -> None:
        event = record.response.event
        original = record.response
        role_ids = proposal.role_ids
        newer = db.execute(
            "SELECT payload FROM runs WHERE scope=? AND seq>? ORDER BY seq",
            (self.history.scope, seq),
        )
        for (payload,) in newer:
            latest = RunRecord.model_validate_json(payload)
            later_event = latest.response.event
            if (
                later_event.job_id == event.job_id
                and later_event.user_id == event.user_id
                and latest.response.decision.reason_code != "DUPLICATE_EVENT"
                and (
                    latest.job_fingerprint != record.job_fingerprint
                    or latest.profile_fingerprint != record.profile_fingerprint
                )
            ):
                current = latest.response
                before, after = original.verification, current.verification
                if (
                    current.decision.reason_code != "NO_MATERIAL_CHANGE"
                    or current.source_status != original.source_status
                    or not (
                        before and after and original.personalization and current.personalization
                    )
                    or material_signature(before) != material_signature(after)
                    or personal_signature(original.personalization, before)
                    != personal_signature(current.personalization, after)
                ):
                    raise ValueError(
                        "이후 공고 또는 프로필이 변경되었습니다. 최신 제안을 확인해 주세요."
                    )
                names = {role.role_id: role.text.casefold() for role in before.roles}
                by_name = {role.text.casefold(): role.role_id for role in after.roles}
                if len(by_name) != len(after.roles):
                    raise ValueError("변경된 직무를 다시 확인해야 합니다.")
                role_ids = [by_name[names[key]] for key in proposal.role_ids]
                record = latest
        try:
            current_revision = self.repository.current_revision(event.job_id)
            if current_revision and current_revision != record.effective_revision:
                raise ValueError("승인 대기 중에 공고의 최신 버전이 바뀌었습니다.")
            job = self.repository.read_job_candidate(event.job_id, record.effective_revision)
            profile = self.repository.read_user_profile(event.user_id)
            current = job_fingerprint(DocumentLookup(self.repository, job, 1, [], []), self.model)
        except (LookupError, OSError, ValueError) as exc:
            raise ValueError("현재 공고 또는 프로필을 다시 확인할 수 없습니다.") from exc
        if (
            current != record.job_fingerprint
            or fingerprint(profile.model_dump(mode="json")) != record.profile_fingerprint
        ):
            raise ValueError("승인 대기 중에 공고 원문 또는 프로필이 변경되었습니다.")
        check = final_decision(
            record.response.verification,
            record.response.personalization,
            DecisionProposal(action="recommend", role_ids=role_ids, reason="승인 검증"),
            None,
            history_consulted=False,
            now=datetime.now(UTC),
        )
        if check.action != "recommend":
            raise ValueError("마감 또는 지원 자격을 다시 확인해야 합니다.")
        if not proposal.draft:
            raise ValueError("유효한 ROUTE 공고 초안이 없습니다.")
        current_response = record.response.model_copy(update={"decision": check})
        if draft_from_assessment(job, current_response) != proposal.draft:
            raise ValueError("현재 캘린더 초안이 사용자가 선택한 제안과 다릅니다.")

    def _write_calendar(self, db, proposal: Approval) -> None:
        key = source_key(str(proposal.draft.sourceUrl))
        prior = db.execute(
            "SELECT url_key, job_id, payload FROM calendar WHERE scope=? AND (url_key=? OR job_id=?)",
            (self.history.scope, key, proposal.job_id),
        ).fetchall()
        if len(prior) > 1 or (prior and prior[0][1] != proposal.job_id):
            raise ValueError("동일한 URL의 공고가 이미 등록되어 있습니다.")
        old = CalendarJob.model_validate_json(prior[0][2]) if prior else None
        if old is None and proposal.action == "update":
            raise ValueError("갱신할 캘린더 일정이 없습니다. 새 추천을 확인해 주세요.")
        if old and proposal.action == "recommend":
            if old.model_dump(include=set(JobDraft.model_fields)) != proposal.draft.model_dump():
                raise ValueError("기존 일정이 있습니다. 새 갱신 제안을 확인해 주세요.")
            proposal.calendar_job_id = old.id
            return
        now = datetime.now(UTC)
        job = CalendarJob(
            **proposal.draft.model_dump(),
            id=old.id if old else uuid4(),
            createdAt=old.createdAt if old else now,
            updatedAt=now,
        )
        if old:
            db.execute(
                "UPDATE calendar SET url_key=?, payload=? WHERE scope=? AND job_id=?",
                (key, job.model_dump_json(), self.history.scope, proposal.job_id),
            )
        else:
            db.execute(
                "INSERT INTO calendar VALUES (?,?,?,?)",
                (self.history.scope, key, proposal.job_id, job.model_dump_json()),
            )
        proposal.calendar_job_id = job.id
