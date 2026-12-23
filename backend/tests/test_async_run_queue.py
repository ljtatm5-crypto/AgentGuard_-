"""Durable async run queue tests: enqueue, worker execution, retries, leases and auth."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.desktop import router
from app.core.config import Settings, get_settings
from app.db.session import Base, get_db
from app.models.entities import RunJob, TestRun as RunRecord, TraceEvent
from app.security.access import SlidingWindowRateLimiter, WriteAccessMiddleware
from app.services.agent_adapter import reset_runtime
from app.services.desktop_contract import SEED_AGENT_IDS, SEED_SUITE_ID, ensure_desktop_data
from app.services import run_queue


def build_app(
    db: Session,
    *,
    allow_anonymous: bool = True,
    write_token: str = "",
    worker_token: str = "",
) -> FastAPI:
    application = FastAPI()
    settings = Settings(
        environment="test" if allow_anonymous else "production",
        allow_anonymous_writes=allow_anonymous,
        write_token=write_token,
        worker_token=worker_token,
        audit_log_enabled=False,
    )
    application.add_middleware(
        WriteAccessMiddleware,
        settings_provider=lambda: settings,
        rate_limiter=SlidingWindowRateLimiter(),
    )
    application.include_router(router, prefix="/api/v2")
    application.dependency_overrides[get_db] = lambda: db
    return application


@pytest.fixture
def desktop(monkeypatch):
    cached = get_settings()
    monkeypatch.setattr(cached, "async_runs", False)
    monkeypatch.setattr(cached, "max_cases_per_run", 40)
    monkeypatch.setattr(cached, "async_max_cases_per_run", 200)
    monkeypatch.setattr(cached, "async_job_max_attempts", 3)
    monkeypatch.setattr(cached, "async_job_lease_seconds", 180)
    monkeypatch.setattr(cached, "run_batch_size", 40)
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        ensure_desktop_data(db)
        with TestClient(build_app(db)) as client:
            yield client, db
    reset_runtime()
    engine.dispose()


def test_async_run_enqueues_then_worker_completes(desktop):
    client, db = desktop
    response = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    )
    assert response.status_code == 200, response.text
    run = response.json()
    assert run["status"] == "pending"
    assert run["total"] == 20
    assert run["completed"] == 0
    assert run["pending"] == 20

    job_response = client.get(f"/api/v2/run-jobs/{run['task_id']}")
    assert job_response.status_code == 200, job_response.text
    job = job_response.json()["job"]
    assert job["status"] == "queued"
    assert job["attempts"] == 0

    processed = client.post("/api/v2/run-jobs/process", json={"limit": 1})
    assert processed.status_code == 200, processed.text
    assert processed.json()["processed"] == 1
    assert processed.json()["results"][0]["status"] == "completed"

    final_job = client.get(f"/api/v2/run-jobs/{run['task_id']}").json()
    assert final_job["job"]["status"] == "completed"
    assert final_job["job"]["attempts"] == 1
    assert final_job["run"]["status"] == "passed"
    assert final_job["run"]["completed"] == 20
    assert final_job["run"]["pending"] == 0


def test_sync_default_and_async_limits_are_independent(desktop, monkeypatch):
    client, db = desktop
    cached = get_settings()
    monkeypatch.setattr(cached, "max_cases_per_run", 5)

    rejected = client.post(
        "/api/v2/runs",
        json={"agent_id": SEED_AGENT_IDS["v2.0"], "suite_id": SEED_SUITE_ID},
    )
    assert rejected.status_code == 422
    assert rejected.json()["error_code"] == "run_too_large"
    assert rejected.json()["detail"]["async_mode"] is False

    accepted = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["status"] == "pending"
    assert db.scalar(select(RunJob).where(RunJob.task_id == accepted.json()["task_id"])) is not None

    sync = client.post(
        "/api/v2/runs",
        json={"agent_id": SEED_AGENT_IDS["v2.0"], "suite_id": SEED_SUITE_ID},
    )
    # The same 20-case suite stays over the synchronous limit even with async enabled globally.
    assert sync.status_code == 422


def test_worker_retries_transient_failures_then_marks_rows_needs_review(desktop, monkeypatch):
    client, db = desktop
    monkeypatch.setattr(get_settings(), "async_job_max_attempts", 2)
    calls = 0

    def failing_execute(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise RuntimeError("simulated worker crash")

    monkeypatch.setattr(run_queue, "execute_run_rows", failing_execute)
    created = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    ).json()

    first = run_queue.process_due_jobs(db, limit=1)
    assert first[0]["status"] == "requeued"
    assert first[0]["attempts"] == 1
    job = db.scalar(select(RunJob).where(RunJob.task_id == created["task_id"]))
    assert job.status == "queued"

    second = run_queue.process_due_jobs(db, limit=1)
    assert second[0]["status"] == "failed"
    assert second[0]["attempts"] == 2
    db.refresh(job)
    assert job.status == "failed"
    assert job.worker_id is None
    rows = db.scalars(select(RunRecord).where(RunRecord.task_id == created["task_id"])).all()
    assert len(rows) == 20
    assert all(row.status == "needs_review" for row in rows)
    events = db.scalars(
        select(TraceEvent).where(TraceEvent.run_id.in_([row.id for row in rows]))
    ).all()
    assert len(events) == 20
    assert all(event.params.get("stage") == "async_queue" for event in events)
    assert calls == 2


def test_expired_leases_are_requeued_or_failed_when_exhausted(desktop):
    _, db = desktop
    job = run_queue.enqueue_run_job(
        db,
        task_id="lease-test-task",
        agent_id=SEED_AGENT_IDS["v2.0"],
        suite_id=SEED_SUITE_ID,
    )
    job.status = "running"
    job.attempts = 1
    job.max_attempts = 2
    job.worker_id = "dead-worker"
    job.lease_expires_at = datetime.now(timezone.utc) - timedelta(minutes=5)
    db.commit()

    assert run_queue.requeue_expired_jobs(db) == 1
    db.refresh(job)
    assert job.status == "queued"
    assert job.worker_id is None
    assert "expired" in (job.error or "")

    job.status = "running"
    job.attempts = 2
    job.worker_id = "dead-worker-2"
    job.lease_expires_at = datetime.now(timezone.utc) - timedelta(minutes=5)
    db.commit()
    assert run_queue.requeue_expired_jobs(db) == 0
    db.refresh(job)
    assert job.status == "failed"
    assert "exhausted" in (job.error or "")


def test_worker_token_is_scoped_to_queue_processing(desktop):
    _, db = desktop
    app = build_app(
        db,
        allow_anonymous=False,
        write_token="operator-secret",
        worker_token="worker-secret",
    )
    with TestClient(app) as client:
        assert client.post("/api/v2/run-jobs/process", json={"limit": 1}).status_code == 401
        wrong = client.post(
            "/api/v2/run-jobs/process",
            json={"limit": 1},
            headers={"X-AgentGuard-Worker-Token": "wrong"},
        )
        assert wrong.status_code == 401
        worker = client.post(
            "/api/v2/run-jobs/process",
            json={"limit": 1},
            headers={"X-AgentGuard-Worker-Token": "worker-secret"},
        )
        assert worker.status_code == 200, worker.text
        assert worker.json() == {"processed": 0, "results": []}
        operator = client.post(
            "/api/v2/run-jobs/process",
            json={"limit": 1},
            headers={"Authorization": "Bearer operator-secret"},
        )
        assert operator.status_code == 200

        assert client.get("/api/v2/run-jobs/missing").status_code == 401
        missing = client.get(
            "/api/v2/run-jobs/missing",
            headers={"Authorization": "Bearer operator-secret"},
        )
        assert missing.status_code == 404
        assert missing.json()["error_code"] == "run_job_not_found"


def test_async_settings_read_documented_environment_variables(monkeypatch):
    monkeypatch.setenv("AGENTGUARD_ASYNC_RUNS", "true")
    monkeypatch.setenv("AGENTGUARD_ASYNC_MAX_CASES_PER_RUN", "75")
    monkeypatch.setenv("AGENTGUARD_ASYNC_JOB_MAX_ATTEMPTS", "4")
    monkeypatch.setenv("AGENTGUARD_ASYNC_JOB_LEASE_SECONDS", "240")
    monkeypatch.setenv("AGENTGUARD_WORKER_TOKEN", "worker-env-secret")
    settings = Settings(_env_file=None)
    assert settings.async_runs is True
    assert settings.async_max_cases_per_run == 75
    assert settings.async_job_max_attempts == 4
    assert settings.async_job_lease_seconds == 240
    assert settings.worker_token == "worker-env-secret"


def test_run_jobs_schema_bootstrap_is_additive_and_idempotent():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    with Session(engine) as db:
        assert "run_jobs" not in __import__("sqlalchemy").inspect(engine).get_table_names()
        run_queue.ensure_run_jobs_table(db)
        run_queue.ensure_run_jobs_table(db)
        assert "run_jobs" in __import__("sqlalchemy").inspect(engine).get_table_names()
        assert "agents" not in __import__("sqlalchemy").inspect(engine).get_table_names()
