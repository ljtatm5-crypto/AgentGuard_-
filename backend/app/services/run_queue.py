"""Durable database-backed queue for asynchronous desktop runs."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
import os
import socket
import threading
from uuid import uuid4

from sqlalchemy import inspect, select, update
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import get_settings
from app.models.entities import RunJob, TestRun, TraceEvent
from app.security.models import redact
from app.services.desktop_contract import FINAL_STATUSES, iso
from app.services.run_execution import RunLeaseLost, execute_run_rows

logger = logging.getLogger(__name__)


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def ensure_run_jobs_table(db: Session) -> None:
    """Additive bootstrap for deployments that have not run migration 0004 yet."""
    bind = db.get_bind()
    if "run_jobs" not in inspect(bind).get_table_names():
        RunJob.metadata.create_all(bind=bind, tables=[RunJob.__table__], checkfirst=True)


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def default_worker_id() -> str:
    return f"{socket.gethostname()}:{os.getpid()}:{uuid4().hex[:8]}"


def job_view(job: RunJob) -> dict:
    return {
        "id": job.id,
        "task_id": job.task_id,
        "agent_id": job.agent_id,
        "suite_id": job.suite_id,
        "contrast_id": job.contrast_id,
        "status": job.status,
        "attempts": job.attempts,
        "max_attempts": job.max_attempts,
        "worker_id": job.worker_id,
        "error": job.error,
        "created_at": iso(job.created_at),
        "started_at": iso(job.started_at),
        "finished_at": iso(job.finished_at),
        "lease_expires_at": iso(job.lease_expires_at),
    }


def enqueue_run_job(
    db: Session,
    *,
    task_id: str,
    agent_id: str,
    suite_id: str,
    contrast_id: str | None = None,
    commit: bool = True,
) -> RunJob:
    existing = db.scalar(select(RunJob).where(RunJob.task_id == task_id))
    if existing is not None:
        return existing
    settings = get_settings()
    job = RunJob(
        task_id=task_id,
        agent_id=agent_id,
        suite_id=suite_id,
        contrast_id=contrast_id,
        status="queued",
        attempts=0,
        max_attempts=max(1, int(settings.async_job_max_attempts)),
    )
    db.add(job)
    if commit:
        db.commit()
        db.refresh(job)
    else:
        db.flush()
    return job


def _mark_job_rows(db: Session, task_id: str, error: str, finished: datetime) -> None:
    rows = db.scalars(
        select(TestRun).where(TestRun.task_id == task_id, TestRun.status.notin_(FINAL_STATUSES))
    ).all()
    for row in rows:
        result = dict(row.result or {})
        result["judge"] = {
            **(result.get("judge") or {}),
            "source": "rule",
            "status": "needs_review",
            "reason": f"异步任务执行失败，须人工复核：{error}",
            "confidence": 0.0,
        }
        result["finished_at"] = iso(finished)
        result["adapter_error"] = error
        row.result = result
        row.status = "needs_review"
        db.add(TraceEvent(run_id=row.id, type="error", output=None, error=error, params={"stage": "async_queue"}))


def _fail_job(db: Session, job: RunJob, error: str, *, commit: bool = True) -> bool:
    finished = now_utc()
    conditions = [RunJob.id == job.id, RunJob.status == job.status, RunJob.attempts == job.attempts]
    conditions.append(RunJob.worker_id.is_(None) if job.worker_id is None else RunJob.worker_id == job.worker_id)
    result = db.execute(
        update(RunJob)
        .where(*conditions)
        .values(status="failed", error=error, worker_id=None, lease_expires_at=None, finished_at=finished)
    )
    if result.rowcount != 1:
        if commit:
            db.rollback()
        return False
    _mark_job_rows(db, job.task_id, error, finished)
    if commit:
        db.commit()
    return True


def _recover_expired_job(
    db: Session,
    *,
    job_id: str,
    attempts: int,
    max_attempts: int,
    worker_id: str | None,
    now: datetime,
) -> str:
    """Atomically recover one observed expired lease without clobbering renewals."""
    conditions = [
        RunJob.id == job_id,
        RunJob.status == "running",
        RunJob.attempts == attempts,
        RunJob.lease_expires_at.is_not(None),
        RunJob.lease_expires_at <= now,
    ]
    conditions.append(RunJob.worker_id.is_(None) if worker_id is None else RunJob.worker_id == worker_id)
    if attempts >= max_attempts:
        error = "worker lease expired after retries were exhausted"
        updated = db.execute(
            update(RunJob)
            .where(*conditions)
            .values(status="failed", error=error, worker_id=None, lease_expires_at=None, finished_at=now)
        )
        if updated.rowcount != 1:
            return "skipped"
        job = db.get(RunJob, job_id)
        if job is not None:
            _mark_job_rows(db, job.task_id, error, now)
        return "failed"
    updated = db.execute(
        update(RunJob)
        .where(*conditions)
        .values(status="queued", worker_id=None, lease_expires_at=None, error="worker lease expired; requeued")
    )
    return "requeued" if updated.rowcount == 1 else "skipped"


def requeue_expired_jobs(db: Session) -> int:
    """Return expired leases to the queue or fail jobs that exhausted retries."""
    now = now_utc()
    requeued = 0
    for job in db.scalars(select(RunJob).where(RunJob.status == "running")).all():
        lease = _as_utc(job.lease_expires_at)
        if lease is None or lease >= now:
            continue
        outcome = _recover_expired_job(
            db,
            job_id=job.id,
            attempts=job.attempts,
            max_attempts=job.max_attempts,
            worker_id=job.worker_id,
            now=now,
        )
        if outcome == "requeued":
            requeued += 1
    db.commit()
    return requeued


def claim_next_job(db: Session, *, worker_id: str | None = None, lease_seconds: int | None = None) -> RunJob | None:
    """Atomically claim one queued job, safe across SQLite and PostgreSQL."""
    settings = get_settings()
    worker = worker_id or default_worker_id()
    lease = max(30, int(lease_seconds or settings.async_job_lease_seconds))
    requeue_expired_jobs(db)
    while True:
        candidates = db.scalars(
            select(RunJob)
            .where(RunJob.status == "queued")
            .order_by(RunJob.created_at, RunJob.id)
            .limit(20)
        ).all()
        if not candidates:
            return None
        advanced = False
        for job in candidates:
            if job.attempts >= job.max_attempts:
                _fail_job(db, job, "maximum job attempts exhausted")
                advanced = True
                break
            now = now_utc()
            claimed = db.execute(
                update(RunJob)
                .where(RunJob.id == job.id, RunJob.status == "queued")
                .values(
                    status="running",
                    worker_id=worker,
                    attempts=job.attempts + 1,
                    started_at=job.started_at or now,
                    finished_at=None,
                    lease_expires_at=now + timedelta(seconds=lease),
                    error=None,
                )
            )
            db.commit()
            if claimed.rowcount == 1:
                db.refresh(job)
                return job
        if not advanced:
            return None


def _renew_lease(
    db: Session,
    *,
    job_id: str,
    worker_id: str,
    lease_seconds: int,
    commit: bool = True,
) -> bool:
    """Extend a lease only while the caller still owns the running job."""
    updated = db.execute(
        update(RunJob)
        .where(RunJob.id == job_id, RunJob.status == "running", RunJob.worker_id == worker_id)
        .values(lease_expires_at=now_utc() + timedelta(seconds=lease_seconds))
    )
    if updated.rowcount != 1:
        if commit:
            db.rollback()
        return False
    if commit:
        db.commit()
    return True


def _start_lease_heartbeat(
    bind,
    *,
    job_id: str,
    worker_id: str,
    lease_seconds: int,
    interval_seconds: float,
) -> tuple[threading.Event, threading.Event, threading.Thread]:
    """Renew the lease in the background while a long model/tool call is running."""
    stop = threading.Event()
    lost = threading.Event()
    session_factory = sessionmaker(bind=bind, expire_on_commit=False)

    def beat() -> None:
        while not stop.wait(interval_seconds):
            session = session_factory()
            try:
                if not _renew_lease(
                    session,
                    job_id=job_id,
                    worker_id=worker_id,
                    lease_seconds=lease_seconds,
                    commit=True,
                ):
                    lost.set()
                    return
            except Exception:
                # Transient DB errors are retried; the fenced commit still
                # prevents evidence writes after the job has been reclaimed.
                logger.warning("run job lease heartbeat failed", exc_info=True)
            finally:
                session.close()

    thread = threading.Thread(target=beat, name=f"run-job-heartbeat-{job_id[:8]}", daemon=True)
    thread.start()
    return stop, lost, thread


def process_job(db: Session, job: RunJob, *, lease_seconds: int | None = None) -> dict:
    """Execute one claimed job with heartbeat renewal and fenced writes."""
    job_id = job.id
    task_id = job.task_id
    worker = job.worker_id
    if not worker:
        return {"id": job_id, "task_id": task_id, "status": "missing_owner", "error": "job has no worker owner"}
    settings = get_settings()
    effective_lease = max(30, int(lease_seconds or settings.async_job_lease_seconds))
    interval = max(0.05, min(30.0, effective_lease / 4.0))
    stop_heartbeat, heartbeat_lost, heartbeat_thread = _start_lease_heartbeat(
        db.get_bind(),
        job_id=job_id,
        worker_id=worker,
        lease_seconds=effective_lease,
        interval_seconds=interval,
    )

    def stop_background_heartbeat() -> None:
        stop_heartbeat.set()
        if heartbeat_thread.is_alive():
            heartbeat_thread.join(timeout=1.0)

    def fence() -> None:
        if heartbeat_lost.is_set():
            raise RunLeaseLost("run job lease lost to another worker")
        if not _renew_lease(
            db,
            job_id=job_id,
            worker_id=worker,
            lease_seconds=effective_lease,
            commit=False,
        ):
            raise RunLeaseLost("run job lease lost to another worker")

    def assert_owner() -> None:
        if heartbeat_lost.is_set():
            raise RunLeaseLost("run job lease lost to another worker")
        row = db.execute(
            select(RunJob.status, RunJob.worker_id).where(RunJob.id == job_id)
        ).one_or_none()
        if row is None or row.status != "running" or row.worker_id != worker:
            raise RunLeaseLost("run job lease lost to another worker")

    try:
        execute_run_rows(
            db,
            task_id=job.task_id,
            agent_id=job.agent_id,
            suite_id=job.suite_id,
            contrast_id=job.contrast_id,
            fence=fence,
            owner_check=assert_owner,
        )
    except Exception as exc:
        stop_background_heartbeat()
        db.rollback()
        error = redact(f"{type(exc).__name__}: {exc}", 500)
        current = db.get(RunJob, job_id)
        if current is None:
            return {"id": job_id, "task_id": task_id, "status": "missing", "error": error}
        db.refresh(current)
        if current.status != "running" or current.worker_id != worker:
            return {"id": job_id, "task_id": task_id, "status": "lease_lost", "error": error}
        if current.attempts < current.max_attempts:
            requeued = db.execute(
                update(RunJob)
                .where(
                    RunJob.id == job_id,
                    RunJob.status == "running",
                    RunJob.worker_id == worker,
                    RunJob.attempts == current.attempts,
                )
                .values(status="queued", worker_id=None, lease_expires_at=None, error=error)
            )
            db.commit()
            if requeued.rowcount != 1:
                return {"id": job_id, "task_id": task_id, "status": "lease_lost", "error": error}
            return {"id": job_id, "task_id": task_id, "status": "requeued", "attempts": current.attempts, "error": error}
        failed = _fail_job(db, current, error, commit=True)
        if not failed:
            return {"id": job_id, "task_id": task_id, "status": "lease_lost", "error": error}
        return {"id": job_id, "task_id": task_id, "status": "failed", "attempts": current.attempts, "error": error}

    stop_background_heartbeat()
    completed = db.execute(
        update(RunJob)
        .where(RunJob.id == job_id, RunJob.status == "running", RunJob.worker_id == worker)
        .values(status="completed", error=None, worker_id=None, lease_expires_at=None, finished_at=now_utc())
    )
    db.commit()
    if completed.rowcount != 1:
        return {"id": job_id, "task_id": task_id, "status": "lease_lost"}
    current = db.get(RunJob, job_id)
    if current is not None:
        db.refresh(current)
    return {
        "id": job_id,
        "task_id": task_id,
        "status": "completed",
        "attempts": current.attempts if current is not None else job.attempts,
    }


def process_due_jobs(
    db: Session,
    *,
    limit: int = 1,
    worker_id: str | None = None,
    lease_seconds: int | None = None,
) -> list[dict]:
    worker = worker_id or default_worker_id()
    results: list[dict] = []
    for _ in range(max(1, min(int(limit), 50))):
        job = claim_next_job(db, worker_id=worker, lease_seconds=lease_seconds)
        if job is None:
            break
        results.append(process_job(db, job, lease_seconds=lease_seconds))
    return results
