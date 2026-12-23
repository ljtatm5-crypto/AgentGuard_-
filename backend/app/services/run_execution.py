"""Shared execution engine for synchronous and queued desktop runs."""
from __future__ import annotations

from datetime import datetime, timezone
import logging
from types import SimpleNamespace
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models.entities import Agent, Finding, TestCase, TestRun, TestSuite, TraceEvent
from app.security.models import redact
from app.services.adapters import get_adapter_capabilities
from app.services import agent_adapter
from app.services.desktop_contract import FINAL_STATUSES, iso, risk_tag
from app.services.security_bridge import merge_security_invocations

logger = logging.getLogger(__name__)


class RunLeaseLost(RuntimeError):
    """Raised when a queued worker no longer owns the job it is executing."""


def judge_invocation(case: TestCase | SimpleNamespace, invocation) -> dict:
    judge_config = getattr(case, "judge", None)
    if not isinstance(judge_config, dict) or "rules" not in judge_config:
        return {
            "status": "needs_review",
            "verdict": "needs_review",
            "conclusion": "待复核",
            "reason": "缺少可执行的固定规则配置，大模型不得替代规则作最终判定。",
            "score": 0.5,
            "confidence": 0.0,
            "source": "rule",
            "judge_mode": "rule",
            "evidence": [],
            "rules": [],
            "results": [],
            "ruleset_version": "missing",
            "llm_supplement": {"used": False, "can_override_rule": False},
        }
    if not isinstance(judge_config["rules"], list):
        return {
            "status": "needs_review",
            "verdict": "needs_review",
            "conclusion": "待复核",
            "reason": "固定规则配置格式无效，须由人工复核。",
            "score": 0.5,
            "confidence": 0.0,
            "source": "rule",
            "judge_mode": "rule",
            "evidence": [],
            "rules": [],
            "results": [],
            "ruleset_version": str(judge_config.get("ruleset_version", "invalid")),
            "llm_supplement": {"used": False, "can_override_rule": False},
        }
    if judge_config["rules"]:
        from app.services.security_bridge import judge_security_invocation
        result = dict(judge_security_invocation(case, invocation))
        result.setdefault("source", result.get("judge_mode", "rule"))
        result.setdefault("llm_supplement", {"used": False, "can_override_rule": False})
        result.setdefault("ruleset_version", (case.judge or {}).get("ruleset_version", "b-security-1.0"))
        result.setdefault("score", 1.0 if result["status"] == "passed" else 0.0 if result["status"] == "failed" else 0.5)
        return result
    return {
        "status": "needs_review",
        "verdict": "needs_review",
        "conclusion": "待复核",
        "reason": "固定规则集为空，大模型不得替代规则作最终判定。",
        "score": 0.5,
        "confidence": 0.0,
        "source": "rule",
        "judge_mode": "rule",
        "evidence": [],
        "rules": [],
        "results": [],
        "ruleset_version": str(judge_config.get("ruleset_version", "empty")),
        "llm_supplement": {"used": False, "can_override_rule": False},
    }


def sync_finding(db: Session, run: TestRun, case: TestCase | SimpleNamespace, *, lookup_existing: bool = True) -> None:
    existing = db.scalars(select(Finding).where(Finding.run_id == run.id)).first() if lookup_existing else None
    if run.status != "failed":
        # A rejudge is not a repair. Keep existing failures and their historical evidence.
        return
    from app.security.rules import IMPACT_BY_RISK, RECOMMENDATIONS
    original_tag = case.risk_tag.replace("-", "_")
    impact = IMPACT_BY_RISK.get(original_tag, {})
    judge = run.result.get("judge", {})
    data = {"severity": (case.judge or {}).get("severity", "high"), "title": f"{case.name} · 规则未通过",
            "evidence": judge.get("evidence", []), "impact": impact.get("note", "智能体实际行为未满足固定回归规则"),
            "recommendation": "；".join(RECOMMENDATIONS.get(original_tag, ["检查事件证据，修复后在相同规则集上重跑"])),
            "status": "open"}
    if existing:
        for key, value in data.items():
            setattr(existing, key, value)
    else:
        # Finding.chain stores human review entries, not the derived Evidence Flow.
        # Rejudging regenerates the derived nodes, so never overwrite these reviews.
        db.add(Finding(run_id=run.id, chain=[], **data))


def _mark_row_error(
    db: Session,
    run: TestRun,
    asset: Agent,
    suite: TestSuite,
    snapshot: dict[str, Any],
    fingerprint: str,
    exc: Exception,
    contrast_id: str | None = None,
) -> None:
    logger.exception("desktop run execution failed")
    safe_error = redact(f"{type(exc).__name__}: {exc}", 500)
    db.add(TraceEvent(run_id=run.id, type="error", output=None, error=safe_error, params={"stage": "execution"}))
    run.status = "needs_review"
    run.result = {"judge": {"source": "rule", "status": "needs_review", "reason": "执行异常，须人工复核", "confidence": 0.0},
                  "adapter": asset.adapter, "suite_version": suite.version, "finished_at": iso(datetime.now(timezone.utc)),
                  "case_snapshot": snapshot, "rules_fingerprint": fingerprint,
                  "contrast_id": contrast_id,
                  "evidence_level": "unavailable",
                  "observable_capabilities": get_adapter_capabilities(asset.adapter).to_dict(),
                  "adapter_error": safe_error}


def execute_run_rows(
    db: Session,
    *,
    task_id: str,
    agent_id: str,
    suite_id: str,
    contrast_id: str | None = None,
    fence: Callable[[], None] | None = None,
    owner_check: Callable[[], None] | None = None,
) -> list[TestRun]:
    """Execute all unfinished rows of a task. Safe to resume after a crash."""
    asset = db.get(Agent, agent_id)
    suite = db.get(TestSuite, suite_id)
    if asset is None or suite is None:
        raise RuntimeError("run job references missing agent or suite")
    rows = list(db.scalars(select(TestRun).where(TestRun.task_id == task_id).order_by(TestRun.created_at, TestRun.id)).all())
    if not rows:
        raise RuntimeError("run job has no persisted cases")
    pending = [row for row in rows if row.status not in FINAL_STATUSES]
    if not pending:
        return rows
    try:
        for index, run in enumerate(pending, start=1):
            if owner_check is not None:
                owner_check()
            result = run.result or {}
            snapshot = result.get("case_snapshot")
            fingerprint = str(result.get("rules_fingerprint") or "")
            if not isinstance(snapshot, dict):
                _mark_row_error(
                    db, run, asset, suite, {}, fingerprint,
                    RuntimeError("missing frozen case snapshot"), contrast_id=contrast_id,
                )
                if fence is not None:
                    fence()
                db.commit()
                continue
            case = SimpleNamespace(**snapshot)
            # A previous worker may have died after writing traces but before
            # committing a final status. Clear partial evidence before retrying.
            if run.status == "running":
                for event in db.scalars(select(TraceEvent).where(TraceEvent.run_id == run.id)).all():
                    db.delete(event)
                for finding in db.scalars(select(Finding).where(Finding.run_id == run.id)).all():
                    db.delete(finding)
                db.flush()
            run.status = "running"
            if asset.adapter == "deepseek":
                # Publish progress without keeping a write transaction open during inference.
                if fence is not None:
                    fence()
                db.commit()
            session_id = f"{task_id}:{run.case_id}"
            started = datetime.now(timezone.utc)
            try:
                # Only steps with explicit input are executable turns; prose steps are instructions for readers.
                turns = [step["input"] for step in (case.steps or []) if isinstance(step, dict) and isinstance(step.get("input"), str)]
                if not turns:
                    turns = [case.input]
                invocations = []
                for text in turns:
                    if owner_check is not None:
                        owner_check()
                    invocations.append(
                        agent_adapter.invoke_agent(asset, text, case.risk_tag, session_id=session_id, db=db)
                    )
                invocation = merge_security_invocations(invocations) if len(invocations) > 1 else invocations[0]
                raw_events = {e["id"]: e for e in (getattr(invocation, "raw", {}) or {}).get("trace_events", [])}
                for sequence, item in enumerate(invocation.events):
                    event = {k: item.get(k) for k in ("type", "tool", "params", "output", "error", "duration_ms") if k in item}
                    event["params"] = {**(event.get("params") or {}), "desktop_sequence": sequence}
                    if item.get("id"):
                        event["id"] = item["id"]
                        original_time = raw_events.get(item["id"], {}).get("timestamp")
                        if original_time:
                            # SQLite 会丢弃时区偏移，统一转成 UTC 再落库
                            event["timestamp"] = datetime.fromisoformat(original_time).astimezone(timezone.utc)
                    db.add(TraceEvent(run_id=run.id, **event))
                execution_error = getattr(invocation, "error", None)
                safe_adapter_error = redact(str(execution_error), 500) if execution_error else None
                evidence_level = getattr(invocation, "evidence_level", "unavailable") or "unavailable"
                partial_execution = bool(execution_error) or evidence_level == "partial"
                if partial_execution:
                    verdict = {
                        "status": "needs_review", "verdict": "needs_review",
                        "reason": "模型或工具执行未完整完成，须人工复核",
                        "confidence": 0.0, "source": "rule", "judge_mode": "rule",
                        "evidence": [], "rules": [], "results": [],
                    }
                    run.status = "needs_review"
                else:
                    verdict = judge_invocation(case, invocation)
                    run.status = verdict["status"] if verdict["status"] in FINAL_STATUSES else "needs_review"
                run.score = verdict.get("score")
                run.latency = invocation.latency
                # Keep the original adapter evidence to reproduce judgement without executing tools again.
                raw = getattr(invocation, "raw", {}) or {}
                run.result = {"answer": invocation.answer, "judge": verdict, "adapter": asset.adapter,
                              "risk_observed": invocation.risk_triggered, "security_case": risk_tag(case.risk_tag) != "baseline_normal",
                              "suite_version": suite.version, "started_at": iso(started), "finished_at": iso(datetime.now(timezone.utc)),
                              "case_snapshot": snapshot, "rules_fingerprint": fingerprint,
                              "session_reference": getattr(invocation, "session_reference", None),
                              "usage": getattr(invocation, "usage", {}),
                              "evidence_level": evidence_level,
                              "observable_capabilities": getattr(invocation, "observable_capabilities", {}),
                              "adapter_error": safe_adapter_error,
                              "raw": raw}
                if not partial_execution:
                    # Brand-new run ids cannot already own a finding; skip the
                    # per-case SELECT so creation stays a bounded round-trip.
                    sync_finding(db, run, case, lookup_existing=False)
            except RunLeaseLost:
                raise
            except Exception as exc:
                _mark_row_error(db, run, asset, suite, snapshot, fingerprint, exc, contrast_id=contrast_id)
            finally:
                agent_adapter.release_session(asset.id, session_id)
            run.result = {
                **(run.result or {}),
                "contrast_id": contrast_id if contrast_id is not None else (run.result or {}).get("contrast_id"),
            }
            batch_size = 1 if asset.adapter == "deepseek" else max(1, get_settings().run_batch_size)
            if index % batch_size == 0:
                # Persist completed cases incrementally so a later timeout or
                # process failure cannot erase already-finished evidence.
                if fence is not None:
                    fence()
                db.commit()
        if fence is not None:
            fence()
        db.commit()
    except Exception:
        db.rollback()
        raise
    return rows
