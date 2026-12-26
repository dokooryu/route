import shutil
from concurrent.futures import ThreadPoolExecutor
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
from scripted_model import install_model

from app.config import Settings
from app.demo import DEMO_USER, DemoRepository
from app.main import create_app
from app.repositories.approval import ApprovalStore
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory


def build_demo(tmp_path, monkeypatch, *, interval=0.01):
    repository = FixtureRepository(shutil.copytree(FixtureRepository().root, tmp_path / "fixtures"))
    settings = Settings(
        _env_file=None,
        langsmith_tracing=False,
        openai_api_key=None,
        openai_model=None,
        agent_state_path=tmp_path / "demo.sqlite3",
        route_agent_demo_token="only-a-fake-test-secret-abcdef123456",
        agent_replay_interval_seconds=interval,
    )
    factory = install_model(monkeypatch)
    return (
        create_app(settings, repository=repository, demo_model_factory=factory),
        settings,
        repository,
        factory,
    )


def headers(settings, session=None):
    return {
        "X-Route-Demo-Token": settings.route_agent_demo_token.get_secret_value(),
        "X-Route-Demo-Session": str(session or uuid4()),
    }


def step(client):
    response = client.post("/demo/step")
    assert response.status_code == 200, response.text
    data = response.json()
    assert not data["runs"][0]["assessment"]["error"], data["runs"][0]
    return data


def answer(client, run_id, verb="approve"):
    return client.post(f"/demo/approvals/{run_id}", json={"decision": verb})


def proposal(data):
    return data["runs"][0]["assessment"]["run_id"]


def test_approval_update_rejection_and_isolation(tmp_path, monkeypatch):
    app, settings, repository, factory = build_demo(tmp_path, monkeypatch)
    owner = headers(settings)
    with TestClient(app, headers=owner) as client:
        state = step(client)
        first = proposal(state)
        assert state["runs"][0]["assessment"]["decision"]["action"] == "recommend"
        assert state["jobs"] == []
        assert state["approvals"][0]["status"] == "pending"
        # The gateway must authenticate before resolving a session. A second session cannot
        # read or mutate the first one even when it knows a run identifier.
        assert client.get("/demo/state", headers={"X-Route-Demo-Token": "wrong"}).status_code == 404
        with TestClient(app, headers=headers(settings)) as other:
            assert other.get("/demo/state").json()["runs"] == []
            assert answer(other, first).status_code == 404
        execution = answer(client, first).json()
        assert execution["status"] == "completed"
        assert [item["status"] for item in execution["transitions"]] == [
            "pending",
            "approved",
            "completed",
        ]
        assert answer(client, first).json() == execution
        assert answer(client, first, "reject").json() == execution
        assert client.get("/demo/state").json()["jobs"][0]["deadlineDate"] == "2099-03-31"

        duplicate = step(client)
        assert duplicate["runs"][0]["assessment"]["decision"]["reason_code"] == "DUPLICATE_EVENT"
        assert len(duplicate["approvals"]) == 1
        changed = step(client)
        assert changed["runs"][0]["assessment"]["decision"]["action"] == "update"
        updated = answer(client, proposal(changed)).json()
        assert updated["calendar_job_id"] == execution["calendar_job_id"]
        assert updated["status"] == "completed"
        assert client.get("/demo/state").json()["jobs"][0]["deadlineDate"] == "2099-04-07"

        assert step(client)["runs"][0]["assessment"]["decision"]["action"] == "hold"
        assert step(client)["runs"][0]["assessment"]["decision"]["reason_code"] == "INELIGIBLE"
        rejected = answer(client, proposal(step(client)), "reject").json()
        assert rejected["status"] == "rejected"
        assert answer(client, rejected["run_id"]).json() == rejected
        assert len(client.get("/demo/state").json()["jobs"]) == 1
        assert step(client)["runs"][0]["assessment"]["decision"]["reason_code"] == "INELIGIBLE"
        profile_changed = step(client)
        assert profile_changed["runs"][0]["assessment"]["event"]["event_type"] == "profile_updated"
        assert profile_changed["runs"][0]["assessment"]["decision"]["action"] == "recommend"
        assert profile_changed["runs"][0]["assessment"]["verification_reused"]

    restarted = create_app(settings, repository=repository, demo_model_factory=factory)
    with TestClient(restarted, headers=owner) as client:
        assert client.get("/demo/state").json()["jobs"][0]["id"] == execution["calendar_job_id"]
        assert answer(client, first).json() == execution


def test_pending_approval_revalidates_current_revision_and_bytes(tmp_path, monkeypatch):
    app, settings, repository, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        first = proposal(step(client))
        step(client)
        newer = proposal(step(client))
        assert answer(client, first).json()["status"] == "failed"
        amendment = repository.root / "documents/phase2_08_amendment.md"
        with amendment.open("a", encoding="utf-8") as output:
            output.write("공식 공고 수정\n")
        latest = answer(client, newer).json()
        assert latest["status"] == "failed" and "변경" in latest["reason"]
        assert client.get("/demo/state").json()["jobs"] == []


def test_rejected_posting_is_silent_until_a_material_change(tmp_path, monkeypatch):
    app, settings, repository, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        first = proposal(step(client))
        assert answer(client, first, "reject").json()["status"] == "rejected"

        # Changing only the snapshot forces assessment beyond the fingerprint dedupe.
        jd = repository.root / "documents/phase2_08_jd.md"
        with jd.open("a", encoding="utf-8") as output:
            output.write("\n공고 문의는 채용팀 이메일로 부탁드립니다.\n")
        unchanged = step(client)
        assert unchanged["runs"][0]["assessment"]["decision"]["reason_code"] == "NO_MATERIAL_CHANGE"
        assert len(unchanged["approvals"]) == 1

        changed = step(client)
        assert changed["runs"][0]["assessment"]["decision"]["action"] == "recommend"
        assert changed["jobs"] == []
        assert answer(client, proposal(changed)).json()["status"] == "completed"
        assert client.get("/demo/state").json()["jobs"][0]["deadlineDate"] == "2099-04-07"


def test_update_cannot_recreate_a_missing_calendar_entry(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    session = uuid4()
    with TestClient(app, headers=headers(settings, session)) as client:
        assert answer(client, proposal(step(client))).json()["status"] == "completed"
        step(client)
        changed = step(client)
        assert changed["runs"][0]["assessment"]["decision"]["action"] == "update"

        history = RunHistory(settings.agent_state_path, f"demo:{session}")
        with history.connect() as db, db:
            db.execute("DELETE FROM calendar WHERE scope=?", (history.scope,))
        result = answer(client, proposal(changed)).json()
        assert result["status"] == "failed" and "갱신할 캘린더 일정이 없습니다" in result["reason"]
        assert client.get("/demo/state").json()["jobs"] == []


def test_background_replay(tmp_path, monkeypatch):
    import time

    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        assert client.post("/demo/start").status_code == 202
        for _ in range(150):
            state = client.get("/demo/state").json()
            if state["step"] == state["total"]:
                break
            time.sleep(0.04)
        assert state["step"] == state["total"], state
        assert len(state["jobs"]) == 0
        assert state["runs"][0]["assessment"]["event"]["event_type"] == "profile_updated"


def test_two_connections_cannot_register_the_same_approval(tmp_path, monkeypatch):
    app, settings, repository, _ = build_demo(tmp_path, monkeypatch)
    session = uuid4()
    with TestClient(app, headers=headers(settings, session)) as client:
        run_id = UUID(proposal(step(client)))
    scope = f"demo:{session}"

    def execute():
        ledger = RunHistory(settings.agent_state_path, scope)
        store = ApprovalStore(
            ledger, DemoRepository(repository.root, ledger), settings.openai_model
        )
        return store.respond(run_id, True, DEMO_USER)

    with ThreadPoolExecutor(max_workers=2) as workers:
        first, second = list(workers.map(lambda _: execute(), range(2)))
    assert first == second
    assert first.status == "completed"
    store = ApprovalStore(
        RunHistory(settings.agent_state_path, scope), repository, settings.openai_model
    )
    assert [job.id for job in store.view()[1]] == [first.calendar_job_id]
