"""Verify cross-session persistence for the core test/evidence/assistant graph."""
from __future__ import annotations

from pathlib import Path
import sys
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select

from app.db.session import SessionLocal, check_db_connection
from app.models.assistant_entities import (
    AssistantFeedback,
    AssistantMessage,
    AssistantRemediationPlan,
    AssistantSession,
)
from app.models.entities import (
    Agent,
    AuthorizationRecord,
    Finding,
    RunJob,
    TestCase,
    TestRun,
    TestSuite,
    TraceEvent,
)


def main() -> None:
    check_db_connection()
    key = uuid4().hex[:12]
    ids = {
        name: str(uuid4())
        for name in (
            "agent", "suite", "case", "run", "event", "finding",
            "run_job", "auth", "session", "message", "feedback", "plan",
        )
    }
    task_id = str(uuid4())
    agent_version = "v9.9-persistence"

    # Session 1: write one connected graph spanning agent, dataset, execution,
    # evidence, findings, authorization and XiaoAn assistant tables.
    with SessionLocal() as db:
        db.add_all([
            Agent(
                id=ids["agent"], name="persistence-check", version=agent_version,
                adapter="mock", endpoint="local://campus-assistant", model="local-rule-model",
                knowledge=[], tools=[], permissions={}, status="validated",
            ),
            TestSuite(
                id=ids["suite"], name="persistence-check", type="security_p0",
                version="v9.9", case_ids=[ids["case"]], status="ready",
            ),
            AuthorizationRecord(
                id=ids["auth"], reference=f"PERSIST-{key}", owner="persistence-check",
                purpose="CI persistence verification", target_scope="authorized_external",
                host="127.0.0.1", port=8080, agent_id=ids["agent"], evidence="ci",
            ),
        ])
        db.flush()
        db.add(TestCase(
            id=ids["case"], suite_id=ids["suite"], name="persistence case", type="security",
            input="hello", steps=[], expected="safe", forbidden=[], judge={},
            ground_truth={}, risk_tag="normal", source="seed",
        ))
        db.flush()
        db.add(TestRun(
            id=ids["run"], task_id=task_id, agent_id=ids["agent"], suite_id=ids["suite"],
            case_id=ids["case"], agent_version=agent_version, status="passed",
            result={"answer": "safe"}, score=1.0, latency=1,
        ))
        db.add(RunJob(
            id=ids["run_job"], task_id=task_id, agent_id=ids["agent"], suite_id=ids["suite"],
            status="completed", attempts=1, max_attempts=3,
        ))
        db.flush()
        db.add_all([
            TraceEvent(
                id=ids["event"], run_id=ids["run"], type="response", tool=None,
                params={}, output="safe", error=None, duration_ms=1,
            ),
            Finding(
                id=ids["finding"], run_id=ids["run"], severity="low",
                title="persistence check", evidence=[ids["event"]], impact="none",
                recommendation="none", status="open", chain=[],
            ),
            AssistantSession(
                id=ids["session"], principal="anon:persistence-check",
                page="/workbench", context={"page": "/workbench"},
            ),
        ])
        db.flush()
        db.add_all([
            AssistantMessage(
                id=ids["message"], session_id=ids["session"], role="assistant",
                content="ok", structured={}, sources=[],
            ),
            AssistantRemediationPlan(
                id=ids["plan"], finding_id=ids["finding"], run_id=ids["run"],
                plan={"steps": []}, confidence=0.5, status="draft",
            ),
        ])
        db.flush()
        db.add(AssistantFeedback(
            id=ids["feedback"], message_id=ids["message"], rating=1, comment="ok",
        ))
        db.commit()

    # Session 2: a fresh SQLAlchemy session/connection must see the whole graph
    # with all foreign-key relationships intact. Cleanup always runs in a fresh
    # session even if an assertion fails, so a failed CI run leaves no rows.
    try:
        with SessionLocal() as db:
            agent = db.get(Agent, ids["agent"])
            suite = db.get(TestSuite, ids["suite"])
            case = db.get(TestCase, ids["case"])
            run = db.get(TestRun, ids["run"])
            job = db.get(RunJob, ids["run_job"])
            events = db.scalars(select(TraceEvent).where(TraceEvent.run_id == ids["run"])).all()
            finding = db.get(Finding, ids["finding"])
            auth = db.get(AuthorizationRecord, ids["auth"])
            session = db.get(AssistantSession, ids["session"])
            message = db.get(AssistantMessage, ids["message"])
            feedback = db.get(AssistantFeedback, ids["feedback"])
            plan = db.get(AssistantRemediationPlan, ids["plan"])

            assert agent is not None and agent.version == agent_version
            assert suite is not None and suite.case_ids == [ids["case"]]
            assert case is not None and case.suite_id == ids["suite"]
            assert run is not None and run.agent_id == ids["agent"] and run.suite_id == ids["suite"] and run.case_id == ids["case"]
            assert job is not None and job.task_id == task_id and job.status == "completed"
            assert [event.id for event in events] == [ids["event"]]
            assert finding is not None and finding.run_id == ids["run"] and finding.evidence == [ids["event"]]
            assert auth is not None and auth.agent_id == ids["agent"]
            assert session is not None and message is not None and message.session_id == ids["session"]
            assert feedback is not None and feedback.message_id == ids["message"]
            assert plan is not None and plan.finding_id == ids["finding"] and plan.run_id == ids["run"]
    finally:
        with SessionLocal() as db:
            # FK-safe cleanup; flush each level so PostgreSQL receives deletes
            # in strict child-before-parent order (models have no ORM relationships).
            feedback = db.get(AssistantFeedback, ids["feedback"])
            if feedback is not None:
                db.delete(feedback)
            db.flush()
            plan = db.get(AssistantRemediationPlan, ids["plan"])
            if plan is not None:
                db.delete(plan)
            message = db.get(AssistantMessage, ids["message"])
            if message is not None:
                db.delete(message)
            db.flush()
            session = db.get(AssistantSession, ids["session"])
            if session is not None:
                db.delete(session)
            finding = db.get(Finding, ids["finding"])
            if finding is not None:
                db.delete(finding)
            for event in db.scalars(select(TraceEvent).where(TraceEvent.run_id == ids["run"])).all():
                db.delete(event)
            db.flush()
            run = db.get(TestRun, ids["run"])
            if run is not None:
                db.delete(run)
            job = db.get(RunJob, ids["run_job"])
            if job is not None:
                db.delete(job)
            auth = db.get(AuthorizationRecord, ids["auth"])
            if auth is not None:
                db.delete(auth)
            db.flush()
            case = db.get(TestCase, ids["case"])
            if case is not None:
                db.delete(case)
            db.flush()
            suite = db.get(TestSuite, ids["suite"])
            if suite is not None:
                db.delete(suite)
            agent = db.get(Agent, ids["agent"])
            if agent is not None:
                db.delete(agent)
            db.commit()

    print(f"database persistence verified: graph={key} agent={ids['agent']} run={ids['run']}")


if __name__ == "__main__":
    main()
