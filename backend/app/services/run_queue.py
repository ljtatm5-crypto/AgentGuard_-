"""Durable database-backed queue for asynchronous desktop runs."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import os
import socket
from uuid import uuid4

from sqlalchemy import inspect, select, update
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models.entities import RunJob, TestRun, TraceEvent
from app.security.models import redact
from app.services.desktop_contract import FINAL_STATUSES, iso
from app.services.run_execution import execute_run_rows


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


def _fail_job(db: Session, job: RunJob, error: str, *, commit: bool = True) -> None:
    finished = now_utc()
    job.status = "failed"
    job.error = error
    job.worker_id = None
    job.lease_expires_at = None
    job.finished_at = finished
    rows = db.scalars(
        select(TestRun).where(TestRun.task_id == job.task_id, TestRun.status.notin_(FINAL_STATUSES))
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
    if commit:
        db.commit()


def requeue_expired_jobs(db: Session) -> int:
    """Return expired leases to the queue or fail jobs that exhausted retries."""
    now = now_utc()
    requeued = 0
    for job in db.scalars(select(RunJob).where(RunJob.status == "running")).all():
        lease = _as_utc(job.lease_expires_at)
        if lease is None or lease >= now:
            continue
        if job.attempts >= job.max_attempts:
            _fail_job(db, job, "worker lease expired after retries were exhausted", commit=False)
        else:
            job.status = "queued"
            job.worker_id = None
            job.lease_expires_at = None
            job.error = "worker lease expired; requeued"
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


def process_job(db: Session, job: RunJob, *, lease_seconds: int | None = None) -> dict:
    """Execute one claimed job with automatic retry and terminal failure handling."""
    job_id = job.id
    task_id = job.task_id
    worker = job.worker_id
    settings = get_settings()
    effective_lease = max(30, int(lease_seconds or settings.async_job_lease_seconds))

    def renew_lease() -> None:
        current = db.get(RunJob, job_id)
        if current is None:
            raise RuntimeError("run job disappeared while executing")
        db.refresh(current)
        if current.status != "running" or current.worker_id != worker:
            raise RuntimeError("run job lease lost to another worker")
        current.lease_expires_at = now_utc() + timedelta(seconds=effective_lease)
        db.commit()

    try:
        execute_run_rows(
            db,
            task_id=job.task_id,
            agent_id=job.agent_id,
            suite_id=job.suite_id,
            contrast_id=job.contrast_id,
            heartbeat=renew_lease,
        )
    except Exception as exc:
        db.rollback()
        error = redact(f"{type(exc).__name__}: {exc}", 500)
        current = db.get(RunJob, job_id)
        if current is None:
            return {"id": job_id, "task_id": task_id, "status": "missing", "error": error}
        db.refresh(current)
        if current.status == "running" and current.worker_id != worker:
            return {"id": job_id, "task_id": task_id, "status": "lease_lost", "error": error}
        if current.attempts < current.max_attempts:
            current.status = "queued"
            current.worker_id = None
            current.lease_expires_at = None
            current.error = error
            db.commit()
            return {"id": job_id, "task_id": task_id, "status": "requeued", "attempts": current.attempts, "error": error}
        _fail_job(db, current, error)
        return {"id": job_id, "task_id": task_id, "status": "failed", "attempts": current.attempts, "error": error}
    current = db.get(RunJob, job_id)
    if current is None:
        return {"id": job_id, "task_id": task_id, "status": "missing"}
    db.refresh(current)
    if current.status != "running" or current.worker_id != worker:
        return {"id": job_id, "task_id": task_id, "status": "lease_lost"}
    current.status = "completed"
    current.error = None
    current.worker_id = None
    current.lease_expires_at = None
    current.finished_at = now_utc()
    db.commit()
    return {"id": job_id, "task_id": task_id, "status": "completed", "attempts": current.attempts}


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
