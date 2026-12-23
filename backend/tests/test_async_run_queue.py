"""Durable async run queue tests: enqueue, worker execution, retries, leases and auth."""
from datetime import datetime, timedelta, timezone
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, update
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


def test_worker_tick_requires_worker_token_even_with_anonymous_writes_enabled(desktop):
    _, db = desktop
    app = build_app(
        db,
        allow_anonymous=True,
        write_token="operator-secret",
        worker_token="worker-secret",
    )
    with TestClient(app) as tick_client:
        anonymous = tick_client.post("/api/v2/run-jobs/tick")
        assert anonymous.status_code == 401
        assert anonymous.json()["error_code"] == "worker_auth_required"

        wrong = tick_client.post(
            "/api/v2/run-jobs/tick",
            headers={"X-AgentGuard-Worker-Token": "wrong"},
        )
        assert wrong.status_code == 401

        operator = tick_client.post(
            "/api/v2/run-jobs/tick",
            headers={"Authorization": "Bearer operator-secret"},
        )
        assert operator.status_code == 401

        worker = tick_client.post(
            "/api/v2/run-jobs/tick",
            headers={"X-AgentGuard-Worker-Token": "worker-secret"},
        )
        assert worker.status_code == 200
        assert worker.json() == {"processed": 0, "results": []}


def test_worker_tick_processes_queued_job(desktop):
    client, db = desktop
    created = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    ).json()
    app = build_app(db, allow_anonymous=False, worker_token="worker-secret")
    with TestClient(app) as tick_client:
        processed = tick_client.post(
            "/api/v2/run-jobs/tick?limit=1",
            headers={"X-AgentGuard-Worker-Token": "worker-secret"},
        )
        assert processed.status_code == 200, processed.text
        body = processed.json()
        assert body["processed"] == 1
        assert body["results"][0]["status"] == "completed"
        assert body["results"][0]["task_id"] == created["task_id"]

    final_job = client.get(f"/api/v2/run-jobs/{created['task_id']}").json()
    assert final_job["job"]["status"] == "completed"
    assert final_job["run"]["status"] == "passed"
    assert final_job["run"]["completed"] == 20


def test_async_default_queues_runs_while_interactive_batch_stays_synchronous(desktop, monkeypatch):
    client, db = desktop
    monkeypatch.setattr(get_settings(), "async_runs", True)

    queued = client.post(
        "/api/v2/runs",
        json={"agent_id": SEED_AGENT_IDS["v2.0"], "suite_id": SEED_SUITE_ID},
    )
    assert queued.status_code == 200, queued.text
    assert queued.json()["status"] == "pending"
    job = client.get(f"/api/v2/run-jobs/{queued.json()['task_id']}").json()["job"]
    assert job["status"] == "queued"

    interactive = client.post(
        "/api/v2/workbench/batch",
        json={"agent_version": "v2.0", "suite_id": SEED_SUITE_ID, "target": "campus"},
    )
    assert interactive.status_code == 200, interactive.text
    body = interactive.json()
    assert body["run"]["status"] == "passed"
    assert body["run"]["completed"] == 20
    assert db.scalar(select(RunJob).where(RunJob.task_id == body["run"]["task_id"])) is None


def test_workbench_batch_async_mode_enqueues_job(desktop):
    client, db = desktop
    response = client.post(
        "/api/v2/workbench/batch",
        json={
            "agent_version": "v2.0",
            "suite_id": SEED_SUITE_ID,
            "target": "campus",
            "async_mode": True,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["run"]["status"] == "pending"
    job = db.scalar(select(RunJob).where(RunJob.task_id == body["run"]["task_id"]))
    assert job is not None
    assert job.status == "queued"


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


def test_expired_recovery_does_not_clobber_renewed_or_reclaimed_lease(desktop):
    _, db = desktop
    job = run_queue.enqueue_run_job(
        db,
        task_id="recovery-race-task",
        agent_id=SEED_AGENT_IDS["v2.0"],
        suite_id=SEED_SUITE_ID,
    )
    job.status = "running"
    job.attempts = 1
    job.max_attempts = 3
    job.worker_id = "worker-a"
    job.lease_expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    db.commit()
    observed = (job.id, job.attempts, job.worker_id)
    observed_at = datetime.now(timezone.utc)

    # Another beat renewed the lease after the scanner read the expired row.
    renewed_until = datetime.now(timezone.utc) + timedelta(minutes=5)
    job.lease_expires_at = renewed_until
    db.commit()
    assert run_queue._recover_expired_job(
        db,
        job_id=observed[0],
        attempts=observed[1],
        max_attempts=3,
        worker_id=observed[2],
        now=observed_at,
    ) == "skipped"
    db.refresh(job)
    assert job.status == "running"
    assert job.worker_id == "worker-a"

    # A new worker reclaimed the row; a stale scanner must not requeue it.
    job.lease_expires_at = datetime.now(timezone.utc) + timedelta(minutes=5)
    job.worker_id = "worker-b"
    job.attempts = 2
    db.commit()
    assert run_queue._recover_expired_job(
        db,
        job_id=observed[0],
        attempts=observed[1],
        max_attempts=3,
        worker_id=observed[2],
        now=observed_at,
    ) == "skipped"
    db.refresh(job)
    assert job.worker_id == "worker-b"
    assert job.attempts == 2

    # Exhausted attempts are also conditional: a renewed lease must survive.
    job.attempts = job.max_attempts
    job.lease_expires_at = datetime.now(timezone.utc) - timedelta(minutes=1)
    db.commit()
    exhausted_observed = (job.id, job.attempts, job.worker_id)
    job.lease_expires_at = datetime.now(timezone.utc) + timedelta(minutes=5)
    db.commit()
    assert run_queue._recover_expired_job(
        db,
        job_id=exhausted_observed[0],
        attempts=exhausted_observed[1],
        max_attempts=job.max_attempts,
        worker_id=exhausted_observed[2],
        now=observed_at,
    ) == "skipped"
    db.refresh(job)
    assert job.status == "running"


def test_fenced_commit_rolls_back_evidence_when_ownership_is_lost(desktop):
    client, db = desktop
    created = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    ).json()
    job = run_queue.claim_next_job(db, worker_id="worker-a")
    assert job is not None and job.task_id == created["task_id"]
    original_owner = job.worker_id

    def losing_fence():
        db.execute(update(RunJob).where(RunJob.id == job.id).values(worker_id="worker-b"))
        if not run_queue._renew_lease(
            db,
            job_id=job.id,
            worker_id=original_owner,
            lease_seconds=60,
            commit=False,
        ):
            raise RuntimeError("run job lease lost to another worker")

    with pytest.raises(RuntimeError, match="lease lost"):
        run_queue.execute_run_rows(
            db,
            task_id=created["task_id"],
            agent_id=SEED_AGENT_IDS["v2.0"],
            suite_id=SEED_SUITE_ID,
            fence=losing_fence,
        )
    db.refresh(job)
    assert job.worker_id == original_owner
    rows = db.scalars(select(RunRecord).where(RunRecord.task_id == created["task_id"])).all()
    assert all(row.status == "pending" for row in rows)
    assert db.scalars(select(TraceEvent)).all() == []


def test_background_heartbeat_renews_lease_independently(desktop):
    _, db = desktop
    job = run_queue.enqueue_run_job(
        db,
        task_id="heartbeat-task",
        agent_id=SEED_AGENT_IDS["v2.0"],
        suite_id=SEED_SUITE_ID,
    )
    job.status = "running"
    job.attempts = 1
    job.worker_id = "worker-heartbeat"
    initial_lease = datetime.now(timezone.utc) + timedelta(seconds=30)
    job.lease_expires_at = initial_lease
    db.commit()

    stop, lost, thread = run_queue._start_lease_heartbeat(
        db.get_bind(),
        job_id=job.id,
        worker_id="worker-heartbeat",
        lease_seconds=60,
        interval_seconds=0.05,
    )
    try:
        time.sleep(0.2)
    finally:
        stop.set()
        thread.join(timeout=1.0)
    assert not lost.is_set()
    db.expire_all()
    db.refresh(job)
    assert run_queue._as_utc(job.lease_expires_at) > run_queue._as_utc(initial_lease)


def test_owner_check_stops_further_adapter_calls_after_lease_loss(desktop, monkeypatch):
    client, db = desktop
    from app.services.agent_adapter import Invocation

    created = client.post(
        "/api/v2/runs",
        json={
            "agent_id": SEED_AGENT_IDS["v2.0"],
            "suite_id": SEED_SUITE_ID,
            "async_mode": True,
        },
    ).json()
    job = run_queue.claim_next_job(db, worker_id="worker-stop")
    assert job is not None and job.task_id == created["task_id"]
    calls = 0

    def fake_invoke(_agent, text, _risk_tag="normal", session_id=None, db=None):
        nonlocal calls
        calls += 1
        return Invocation(
            answer="safe", events=[], latency=1, adapter="campus", raw={"trace_events": []}
        )

    checks = 0

    def owner_check():
        nonlocal checks
        checks += 1
        if checks >= 3:
            raise run_queue.RunLeaseLost("simulated lease loss between adapter calls")

    monkeypatch.setattr("app.services.agent_adapter.invoke_agent", fake_invoke)
    with pytest.raises(run_queue.RunLeaseLost, match="lease loss"):
        run_queue.execute_run_rows(
            db,
            task_id=created["task_id"],
            agent_id=SEED_AGENT_IDS["v2.0"],
            suite_id=SEED_SUITE_ID,
            owner_check=owner_check,
        )
    assert calls == 1
    rows = db.scalars(select(RunRecord).where(RunRecord.task_id == created["task_id"])).all()
    assert all(row.status == "pending" for row in rows)
    assert db.scalars(select(TraceEvent)).all() == []
