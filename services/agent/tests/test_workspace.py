import asyncio
import json
import time
from uuid import uuid4

from fastapi.testclient import TestClient
from test_demo import build_demo, headers

from app import benchmark
from app.repositories.fixture import FixtureRepository
from app.repositories.history import RunHistory
from app.repositories.workspace import WorkspaceRepository
from app.schemas.assessment import DecisionProposal
from app.schemas.workspace import PostingInput

URL = "https://jobs.example.test/actual?utm_source=copy"


def posting(text="필수: 학사 이상"):
    return {
        "source_url": URL,
        "company": "로컬 테스트 기업",
        "title": "Backend",
        "roles": ["Backend", "Platform"],
        "platform_summary": "플랫폼 요약: 학력 미확인",
        "documents": [
            {"text": text, "kind": "official_jd", "origin": "user_official_jd"},
            {"text": "추가 직무 근거", "kind": "attachment", "origin": "json_jd"},
        ],
    }


def provenance():
    return {
        "status": "confirmed",
        "reason": "기업 페이지, 실제 링크와 직무명이 일치했습니다.",
        "basis": ["structured_publisher_identity", "observed_employer_link_chain"],
        "requested_url": "https://jobs.vendor.example/posting/42",
        "final_url": "https://jobs.vendor.example/posting/42",
        "publisher_name": "로컬 테스트 기업",
        "publisher_url": "https://company.example/careers",
        "company_match": True,
        "role_match": True,
        "posting_identifier": "42",
        "links": [
            {
                "from_url": "https://company.example/careers",
                "target_url": "https://jobs.vendor.example/posting/42",
                "anchor_text": "Backend",
            }
        ],
    }


def test_store_input_revisions_and_scope(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    owner = headers(settings, uuid4())
    with TestClient(app, headers=owner) as client:
        first = client.post("/demo/postings", json={"postings": [posting()]})
        assert first.status_code == 201, first.text
        old = first.json()[0]
        second = client.post("/demo/postings", json={"postings": [posting("필수: 석사 이상")]})
        assert second.status_code == 201, second.text
        current = second.json()[0]
        assert current["job_id"] == old["job_id"]
        assert current["revision"] != old["revision"]
        verb = f"/demo/postings/{old['job_id']}"
        history = client.get(verb, params={"revision": old["revision"]}).json()
        assert history["versions"] == [current["revision"], old["revision"]]
        assert history["platform_summary"] == "플랫폼 요약: 학력 미확인"
        assert history["documents"][0]["text"] == "필수: 학사 이상"
        assert history["documents"][1]["origin"] == "json_jd"
        repeated = client.post("/demo/postings", json={"postings": [posting("필수: 석사 이상")]})
        assert repeated.json()[0]["revision"] == current["revision"]
        assert client.post("/demo/postings", json={"postings": [posting()]}).status_code == 409
        assert client.post(verb + "/assess").json()["decision"]["reason_code"] == "MODEL_REQUIRED"
        with TestClient(app, headers=headers(settings)) as other:
            assert other.get(verb).status_code == 404
            assert other.post(verb + "/assess").status_code == 404
            assert other.get("/demo/state").json()["postings"] == []


def test_server_managed_source_provenance_reaches_existing_job_verification_model(tmp_path):
    history = RunHistory(tmp_path / "provenance.sqlite3", "provenance-session")
    repository = WorkspaceRepository(FixtureRepository().root, history)
    value = PostingInput.model_validate(posting() | {"source_provenance": provenance()})
    (stored,) = repository.save_postings([value])
    candidate = repository.read_job_candidate(stored.job_id)
    assert candidate.source_provenance.status == "confirmed"
    assert candidate.source_provenance.publisher_name == "로컬 테스트 기업"
    assert candidate.source_provenance.links[0].anchor_text == "Backend"


def test_demo_posting_import_rejects_client_supplied_provenance(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        response = client.post(
            "/demo/postings",
            json={"postings": [posting() | {"source_provenance": provenance()}]},
        )
    assert response.status_code == 422
    assert response.json()["detail"] == "SOURCE_PROVENANCE_SERVER_MANAGED"


def test_profile_update_is_scoped_and_does_not_copy_body_to_run(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    value = "private-profile-sample"
    with TestClient(app, headers=headers(settings)) as client:
        created = client.post(
            "/demo/postings",
            json={"postings": [{"source_url": URL, "warnings": ["원문 확인 실패"]}]},
        )
        job_id = created.json()[0]["job_id"]
        raw = client.post(f"/demo/postings/{job_id}/assess").json()
        assert raw["decision"]["reason_code"] == "DOCUMENT_UNAVAILABLE"
        payload = {
            "education": "학사",
            "graduation_status": "expected",
            "expected_graduation": "2027-02",
            "major": value,
            "skills": ["Python"],
            "preferred_regions": ["서울"],
        }
        assert client.post("/demo/profile", json=payload).json() == {"changed": True, "queued": 1}
        for _ in range(100):
            state = client.get("/demo/state").json()
            if not state["profile_reassessment"]:
                break
            time.sleep(0.01)
        assert state["runs"][0]["assessment"]["event"]["event_type"] == "profile_updated"
        assert value not in json.dumps(state, ensure_ascii=False)
        assert client.get("/demo/profile").json()["major"] == value
        assert client.post("/demo/profile", json=payload).json() == {"changed": False, "queued": 0}
        with TestClient(app, headers=headers(settings)) as other:
            assert other.get("/demo/profile").json() is None


def test_import_batch_is_atomic_and_rejects_wrong_owner(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        payload = {
            "postings": [posting(), posting() | {"job_id": "local_unknown"}],
            "auto_assess": True,
        }
        assert client.post("/demo/postings", json=payload).status_code == 404
        view = client.get("/demo/state").json()
        assert view["postings"] == view["runs"] == []


def test_import_can_trigger_assessment_for_each_new_version_without_a_model(tmp_path, monkeypatch):
    app, settings, _, _ = build_demo(tmp_path, monkeypatch)
    with TestClient(app, headers=headers(settings)) as client:
        assert client.post("/demo/postings", json={"postings": [posting()]}).status_code == 201
        assert client.get("/demo/state").json()["runs"] == []

        payload = {
            "postings": [posting(), posting(), {"source_url": "https://jobs.example.test/missing"}],
            "auto_assess": True,
        }
        assert client.post("/demo/postings", json=payload).status_code == 201
        assert client.post("/demo/postings", json=payload).status_code == 201
        view = client.get("/demo/state").json()
        assessments = [run["assessment"] for run in view["runs"]]
        assert [assessment["decision"]["reason_code"] for assessment in assessments] == [
            "DOCUMENT_UNAVAILABLE",
            "MODEL_REQUIRED",
        ]
        assert all(not assessment["tool_calls"] for assessment in assessments)
        assert view["approvals"] == view["jobs"] == []

        revised = {"postings": [posting("필수: 석사 이상")], "auto_assess": True}
        assert client.post("/demo/postings", json=revised).status_code == 201
        amended = client.get("/demo/state").json()["runs"][0]["assessment"]
        assert amended["event"]["event_type"] == "job_updated"
        assert amended["event"]["revision"] != assessments[1]["event"]["revision"]


def test_no_live_flag_only_plans(tmp_path, monkeypatch):
    def unexpected(*args, **kwargs):
        raise AssertionError("planning must not open a model")

    monkeypatch.setattr(benchmark, "make_chat_model", unexpected)
    target = tmp_path / "missing"
    assert benchmark.main(["--case", "real_13", "--output", str(target)]) == 0
    assert not target.exists()
    cases, gold = benchmark.load_corpus()
    assert len(cases) == 21 and sum(case.group == "retrieval" for case in cases) == 2
    assert len(gold) == len(cases)


def test_paired_arms_receive_same_sources_and_report_unknown_price(monkeypatch):
    cases, gold = benchmark.load_corpus()
    case = next(item for item in cases if item.group == "retrieval")
    supplied = {}

    def result(settings):
        return (
            benchmark.Answer(
                verification=None,
                personalization=None,
                decision=DecisionProposal(action="hold", role_ids=[], reason="mock"),
            ),
            {settings.openai_model: {"input_tokens": 9, "output_tokens": 6}},
            0,
            1,
            "mock",
            None,
        )

    async def baseline(settings, event, profile, documents, previous, clock):
        supplied.update({item["document_id"]: item["content"] for item in documents})
        assert not previous
        return result(settings)

    async def route(manager, event):
        job = manager.repository.read_job_candidate(event.job_id, event.revision)
        lookup = benchmark.DocumentLookup(manager.repository, job, 6, [], [])
        assert supplied["platform_summary"] == lookup.documents["platform_summary"]
        for document_id in lookup.references:
            assert supplied[document_id] == manager.repository.read_original_jd(document_id).content
        assert len(supplied) > 2
        return result(manager.settings)

    monkeypatch.setattr(benchmark, "baseline", baseline)
    monkeypatch.setattr(benchmark, "route", route)
    settings = benchmark.Settings(_env_file=None, openai_model="test-model")
    rows = asyncio.run(benchmark.run_case(settings, case, gold[case.case], None, 1))
    assert {row["arm"] for row in rows} == {"baseline", "route"}
    assert all(row["estimated_cost"] is None for row in rows)
    assert "test-model" in benchmark.markdown(benchmark.summarize(rows))
    assert (
        benchmark.estimate_cost((100, 50), {"input_per_million": 2, "output_per_million": 4})
        == 0.0004
    )
