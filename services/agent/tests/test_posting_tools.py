from datetime import date

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.repositories.fixture import FixtureNotFound, FixtureRepository
from app.schemas.event import JobDiscoveredEvent
from app.tools.posting import posting_tools


def test_fixture_data() -> None:
    repository = FixtureRepository()
    job = repository.read_job_candidate("job_001")
    assert job.deadline_date == date(2026, 12, 30)
    assert job.deadline_timezone == "Asia/Seoul"
    assert job.education == "학력 무관"
    assert repository.read_original_jd(job.document_id).document_id == "doc_001"
    assert repository.read_user_profile("user_001").expected_graduation == "2027-02"


@pytest.mark.parametrize(
    "fixture_id", ["missing_001", "../documents/doc_001", "https://example.com"]
)
def test_repository_rejects_unknown_ids_and_paths(fixture_id: str) -> None:
    with pytest.raises(FixtureNotFound):
        FixtureRepository().read_job_candidate(fixture_id)


def test_job_endpoint() -> None:
    with TestClient(create_app(Settings(_env_file=None))) as client:
        job = client.get("/fixtures/jobs/job_001")
        missing = client.get("/fixtures/jobs/job_999")
    assert job.status_code == 200
    assert job.json()["document_id"] == "doc_001"
    assert "content" not in job.json()
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "JOB_NOT_FOUND"


def test_read_tools() -> None:
    event = JobDiscoveredEvent(event_type="job_discovered", job_id="job_001", user_id="user_001")
    read_job, read_jd, read_profile = posting_tools(FixtureRepository(), event)
    assert "먼저 조회" in read_jd.invoke({"document_id": "doc_001"})
    candidate = read_job.invoke({"job_id": event.job_id})
    jd = read_jd.invoke({"document_id": candidate["document_id"]})
    profile = read_profile.invoke({"user_id": event.user_id})
    assert "AI Research" in jd["content"] and "18:00 KST" in jd["content"]
    assert "LLM Agent 개발" in profile["experience"]
    assert "현재 이벤트" in read_profile.invoke({"user_id": "user_999"})
    assert "ID 형식" in read_jd.invoke({"document_id": "../doc_001"})


def test_read_tool_reports_missing_fixture() -> None:
    event = JobDiscoveredEvent(event_type="job_discovered", job_id="job_999", user_id="user_001")
    read_job, _, _ = posting_tools(FixtureRepository(), event)
    assert "'job_999' fixture를 찾을 수 없습니다" in read_job.invoke({"job_id": event.job_id})
