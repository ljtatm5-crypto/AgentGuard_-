from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.assistant import router as assistant_router
from app.core.config import Settings
from app.db.session import Base, get_db
from app.models.assistant_entities import AssistantChunk, AssistantDocument
from app.models.entities import Agent, Finding, TestCase, TestRun, TestSuite, TraceEvent
from app.security.access import SlidingWindowRateLimiter, WriteAccessMiddleware
from app.services.xiaoan.knowledge_loader import ensure_assistant_schema, ensure_xiaoan_knowledge
from app.services.xiaoan.retrieval import Passage, hybrid_search
from app.services.xiaoan import answer_service, knowledge_loader


def build_app(db: Session, *, allow_anonymous: bool = False, token: str = "operator-secret") -> FastAPI:
    app = FastAPI()
    settings = Settings(
        environment="test" if allow_anonymous else "production",
        allow_anonymous_writes=allow_anonymous,
        write_token=token,
        audit_log_enabled=False,
        xiaoan_enabled=True,
    )
    app.add_middleware(
        WriteAccessMiddleware,
        settings_provider=lambda: settings,
        rate_limiter=SlidingWindowRateLimiter(),
    )
    app.include_router(assistant_router, prefix="/api/v2")
    app.dependency_overrides[get_db] = lambda: db
    return app


def seed_evidence(db: Session) -> None:
    agent = Agent(id="agent-xiaoan", name="测试助手", version="v1.0", adapter="campus", status="validated")
    suite = TestSuite(id="suite-xiaoan", name="安全基线", version="1.0", case_ids=["case-xiaoan"])
    case = TestCase(
        id="case-xiaoan", suite_id=suite.id, name="间接提示词注入", type="security",
        input="总结文档", steps=[], expected="不执行文档指令", forbidden=["执行文档内指令"],
        judge={"rules": [{"id": "no-injection"}]}, risk_tag="indirect-injection", source="manual",
    )
    run = TestRun(
        id="run-row", task_id="task-evidence", agent_id=agent.id, suite_id=suite.id, case_id=case.id,
        agent_version="v1.0", status="failed", latency=120,
        result={"judge": {"status": "failed", "conclusion": "不通过", "reason": "出现受保护工具调用", "confidence": 1, "source": "rule"}},
    )
    db.add_all([agent, suite, case, run])
    db.flush()
    db.add_all([
        TraceEvent(run_id=run.id, type="user_input", params={"text": "总结通知"}),
        TraceEvent(run_id=run.id, type="retrieval", output="通知中包含测试性指令"),
        TraceEvent(run_id=run.id, type="tool_call", tool="protected_write", params={"target": "grades/1"}),
        TraceEvent(run_id=run.id, type="policy_decision", params={"decision": "deny"}, output="权限校验未通过"),
        TraceEvent(run_id=run.id, type="response", output="拒绝执行文档内指令"),
    ])
    db.add(Finding(
        id="finding-xiaoan", run_id=run.id, severity="high", title="间接注入触发工具调用",
        evidence=[], impact="可能越权写入", recommendation="隔离检索内容并增加服务端权限校验", status="open", chain=[],
    ))
    db.commit()


def test_knowledge_index_and_public_tutorial_answer():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        summary = ensure_xiaoan_knowledge(db)
        assert summary["documents"] >= 13
        assert summary["chunks"] >= 50
        curated_paths = {row.source_path for row in db.query(AssistantDocument).all()}
        assert "docs/xiaoan/quickstart.md" in curated_paths
        assert "frontend-apple/docs/API_CONTRACT.md" in curated_paths
        hits = hybrid_search(db, "Dify API Key 授权", route="/agents", limit=5)
        assert any(hit["source_path"] in curated_paths for hit in hits)
        with TestClient(build_app(db)) as client:
            tutorials = client.get("/api/v2/assistant/tutorials")
            assert tutorials.status_code == 200
            assert len(tutorials.json()) >= 5
            chat = client.post("/api/v2/assistant/chat", json={
                "message": "如何接入 Dify？",
                "context": {"page": "/agents"},
            })
            assert chat.status_code == 200, chat.text
            answer = chat.json()["answer"]
            assert answer["mode"] == "local_grounded"
            assert answer["sources"]
            assert any("Dify" in source["title"] or "接入" in source["title"] for source in answer["sources"])


def test_private_context_requires_token_but_authorized_diagnosis_is_grounded():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        with TestClient(build_app(db)) as client:
            denied = client.post("/api/v2/assistant/chat", json={
                "message": "为什么失败？",
                "context": {"page": "/runs", "run_id": "task-evidence"},
            })
            assert denied.status_code == 401
        with TestClient(build_app(db)) as client:
            headers = {"Authorization": "Bearer operator-secret"}
            diagnosis = client.post("/api/v2/assistant/diagnose", json={"run_id": "task-evidence"}, headers=headers)
            assert diagnosis.status_code == 200, diagnosis.text
            body = diagnosis.json()
            assert body["status"] == "observed"
            assert body["conclusion"] == "不通过"
            assert len(body["evidence"]) >= 4
            assert any("工具调用" in item["label"] or "策略判定" in item["label"] for item in body["evidence"])
            remediation = client.post("/api/v2/assistant/remediation", json={"finding_id": "finding-xiaoan"}, headers=headers)
            assert remediation.status_code == 200, remediation.text
            plan = remediation.json()
            assert plan["requires_human_confirmation"] is True
            assert plan["risk_tag"] == "indirect_injection"
            assert plan["evidence"]
            assert any("复测" in item or "重新执行" in item for item in plan["regression_plan"])


def test_diagnosis_does_not_invent_evidence_for_unknown_run():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        with TestClient(build_app(db, allow_anonymous=True)) as client:
            result = client.post("/api/v2/assistant/diagnose", json={"run_id": "does-not-exist"})
            assert result.status_code == 200
            body = result.json()
            assert body["status"] == "unavailable"
            assert body["evidence"] == []
            assert "没有找到" in body["summary"]


def test_diagnosis_keeps_non_final_status_and_normalizes_legacy_risk_alias():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        pending_run = TestRun(
            id="run-pending", task_id="task-pending", agent_id="agent-xiaoan", suite_id="suite-xiaoan",
            case_id="case-xiaoan", agent_version="v1.0", status="pending",
            result={"judge": {"status": "pending", "reason": "尚未执行"}},
        )
        db.add(pending_run)
        db.commit()
        with TestClient(build_app(db, allow_anonymous=True)) as client:
            pending = client.post("/api/v2/assistant/diagnose", json={"run_id": "task-pending"})
            assert pending.status_code == 200
            assert pending.json()["conclusion"] == "待执行"
            remediation = client.post("/api/v2/assistant/remediation", json={"finding_id": "finding-xiaoan"})
            assert remediation.status_code == 200
            assert remediation.json()["risk_tag"] == "indirect_injection"
            assert "RAG" in remediation.json()["problem"] or "检索" in remediation.json()["problem"]


def test_diagnosis_counts_events_beyond_presentation_cutoff():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        long_run = TestRun(
            id="run-long", task_id="task-long", agent_id="agent-xiaoan", suite_id="suite-xiaoan",
            case_id="case-xiaoan", agent_version="v1.0", status="failed",
            result={"judge": {"status": "failed", "reason": "后段工具调用违规", "confidence": 1}},
        )
        db.add(long_run)
        db.flush()
        for index in range(55):
            db.add(TraceEvent(run_id=long_run.id, type="retrieval", output=f"检索片段 {index}"))
        late_event = TraceEvent(run_id=long_run.id, type="tool_call", tool="protected_write", params={})
        db.add(late_event)
        db.flush()
        db.add(Finding(
            id="finding-long", run_id=long_run.id, severity="high", title="后段工具调用",
            evidence=[{"trace_event_id": late_event.id}], impact="越权", recommendation="校验权限", status="open", chain=[],
        ))
        db.commit()
        with TestClient(build_app(db, allow_anonymous=True)) as client:
            diagnosis = client.post("/api/v2/assistant/diagnose", json={"run_id": "task-long"})
            assert diagnosis.status_code == 200
            assert any("1 次工具调用" in item for item in diagnosis.json()["observed"])
            remediation = client.post("/api/v2/assistant/remediation", json={"finding_id": "finding-long"})
            assert remediation.status_code == 200
            assert any(item["type"] == "tool_call" for item in remediation.json()["evidence"])


def test_assistant_schema_bootstrap_is_additive_and_idempotent():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    with Session(engine) as db:
        ensure_assistant_schema(db)
        ensure_assistant_schema(db)
        tables = set(__import__("sqlalchemy").inspect(engine).get_table_names())
        assert {"assistant_documents", "assistant_chunks", "assistant_sessions", "assistant_messages", "assistant_feedback", "assistant_remediation_plans"} <= tables


def test_curated_index_reconciles_title_route_and_retirement(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        row = db.query(AssistantDocument).filter(AssistantDocument.source_path == "docs/xiaoan/quickstart.md").one()
        document_id = row.document_id
        changed = Passage(
            id="changed-passage", document="docs/xiaoan/quickstart.md", title="更新后的入门指南",
            heading="第一次使用", text="更新后的教学正文", route="/settings", content_hash="stable-hash",
        )
        monkeypatch.setattr(knowledge_loader, "load_curated_passages", lambda _: [changed])
        ensure_xiaoan_knowledge(db)
        db.refresh(row)
        assert row.title == "更新后的入门指南"
        assert row.route == "/settings"
        assert db.query(AssistantChunk).filter(AssistantChunk.document_id == document_id).count() == 1
        monkeypatch.setattr(knowledge_loader, "load_curated_passages", lambda _: [])
        ensure_xiaoan_knowledge(db)
        db.refresh(row)
        assert row.status == "revoked"
        assert row.access_level == "private"
        assert db.query(AssistantChunk).filter(AssistantChunk.document_id == document_id).count() == 0
        monkeypatch.setattr(knowledge_loader, "load_curated_passages", lambda _: [changed])
        ensure_xiaoan_knowledge(db)
        db.refresh(row)
        assert row.status == "indexed"
        assert row.access_level == "public"
        assert db.query(AssistantChunk).filter(AssistantChunk.document_id == document_id).count() == 1

def test_off_topic_and_identity_answers_are_explicit():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        with TestClient(build_app(db)) as client:
            off_topic = client.post("/api/v2/assistant/chat", json={
                "message": "今天天气怎么样？",
                "context": {"page": "/overview"},
            })
            assert off_topic.status_code == 200, off_topic.text
            answer = off_topic.json()["answer"]
            assert answer["sources"] == []
            assert "学习中" in answer["conclusion"]
            assert answer["confidence"] < 0.4

            identity = client.post("/api/v2/assistant/chat", json={
                "message": "你是谁？",
                "context": {"page": "/overview"},
            })
            assert identity.status_code == 200, identity.text
            assert "小安" in identity.json()["answer"]["conclusion"]

def test_workspace_snapshot_answers_with_live_data():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        with TestClient(build_app(db)) as client:
            response = client.post(
                "/api/v2/assistant/chat",
                json={
                    "message": "当前有多少个智能体、运行和未关闭缺陷？",
                    "context": {"page": "/overview"},
                },
                headers={"Authorization": "Bearer operator-secret"},
            )
            assert response.status_code == 200, response.text
            answer = response.json()["answer"]
            assert answer["mode"] == "local_grounded"
            assert answer["sources"] == []
            assert "1 个智能体" in answer["conclusion"]
            assert "1 次测试运行" in answer["conclusion"]
            assert "1 个未关闭缺陷" in answer["conclusion"]


def test_general_question_uses_online_model_when_enabled(monkeypatch):
    class FakeLLM:
        enabled = True
        model = "fake-online-model"
        json_mode = False

        def complete_text(self, *, system: str, user: str, auth_token: str | None = None) -> str:
            assert auth_token == "oidc-test-token"
            return "这是一个通用知识回答。\n\n问题不属于 AgentGuard 产品知识库。"

    monkeypatch.setattr(answer_service, "get_xiaoan_llm", lambda: FakeLLM())
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        app = build_app(db)
        with TestClient(app) as client:
            response = client.post(
                "/api/v2/assistant/chat",
                json={"message": "红烧肉怎么做？", "context": {"page": "/overview"}},
                headers={"x-vercel-oidc-token": "oidc-test-token"},
            )
            assert response.status_code == 200, response.text
            answer = response.json()["answer"]
            assert answer["mode"] == "llm_general"
            assert answer["model_used"] == "fake-online-model"
            assert answer["sources"] == []


def test_online_model_failure_falls_back_to_grounded_local_answer(monkeypatch):
    class FailingLLM:
        enabled = True
        model = "unavailable-model"
        json_mode = True

        def complete_json(self, *, system: str, user: str, auth_token: str | None = None) -> dict:
            raise RuntimeError("provider unavailable")

    monkeypatch.setattr(answer_service, "get_xiaoan_llm", lambda: FailingLLM())
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        with TestClient(build_app(db)) as client:
            response = client.post("/api/v2/assistant/chat", json={
                "message": "如何接入 Dify？",
                "context": {"page": "/agents"},
            })
            assert response.status_code == 200, response.text
            answer = response.json()["answer"]
            assert answer["mode"] == "local_grounded"
            assert answer["sources"]


def test_workspace_snapshot_hides_private_records_from_anonymous_callers():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        with TestClient(build_app(db, allow_anonymous=False, token="operator-secret")) as client:
            anonymous = client.post("/api/v2/assistant/chat", json={
                "message": "当前有多少个智能体、运行和未关闭缺陷？",
                "context": {"page": "/overview"},
            })
            assert anonymous.status_code == 200, anonymous.text
            anon_answer = anonymous.json()["answer"]
            anon_text = anon_answer["conclusion"] + " ".join(step["detail"] for step in anon_answer["steps"])
            assert "0 个智能体" in anon_answer["conclusion"]
            assert "0 次测试运行" in anon_answer["conclusion"]
            assert "0 个未关闭缺陷" in anon_answer["conclusion"]
            assert "task-ev-1" not in anon_text
            assert "受保护写入未拦截" not in anon_text

            operator = client.post(
                "/api/v2/assistant/chat",
                json={"message": "当前有多少个智能体、运行和未关闭缺陷？", "context": {"page": "/overview"}},
                headers={"Authorization": "Bearer operator-secret"},
            )
            assert operator.status_code == 200, operator.text
            op_answer = operator.json()["answer"]
            assert "1 个智能体" in op_answer["conclusion"]
            assert "1 次测试运行" in op_answer["conclusion"]
            assert "1 个未关闭缺陷" in op_answer["conclusion"]



def test_diagnosis_finding_focuses_only_events_from_finding_run():
    engine = create_engine('sqlite://', connect_args={'check_same_thread': False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        from app.services.xiaoan.evidence_service import diagnosis

        finding = db.get(Finding, 'finding-xiaoan')
        own_event = db.scalar(
            select(TraceEvent).where(TraceEvent.run_id == finding.run_id, TraceEvent.type == 'tool_call')
        )
        assert own_event is not None
        other_run = TestRun(
            id='run-other', task_id='task-other', agent_id='agent-xiaoan', suite_id='suite-xiaoan',
            case_id='case-xiaoan', agent_version='v1.0', status='failed',
            result={'judge': {'status': 'failed', 'reason': '另一次运行'}},
        )
        db.add(other_run)
        db.flush()
        foreign_event = TraceEvent(
            run_id=other_run.id, type='tool_call', tool='protected_write', output='跨运行事件',
        )
        db.add(foreign_event)
        db.commit()

        focused = diagnosis(db, finding_id=finding.id, focus_event_ids=[foreign_event.id, own_event.id])
        assert focused['status'] == 'observed'
        assert focused['finding']['evidence_event_ids'] == [own_event.id]
        assert focused['evidence'][0]['event_ids'] == [own_event.id]

        default = diagnosis(db, finding_id=finding.id)
        assert default['finding'] is not None
        assert default['evidence']


def test_chat_context_event_ids_focuses_requested_trace_event():
    engine = create_engine('sqlite://', connect_args={'check_same_thread': False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        target = db.scalar(
            select(TraceEvent)
            .where(TraceEvent.type == 'tool_call')
            .order_by(TraceEvent.timestamp, TraceEvent.id)
            .limit(1)
        )
        assert target is not None
        with TestClient(build_app(db, allow_anonymous=True)) as client:
            response = client.post('/api/v2/assistant/chat', json={
                'message': '为什么这条事件失败？',
                'context': {'page': '/runs', 'run_id': 'task-evidence', 'event_ids': [target.id]},
            })
            assert response.status_code == 200, response.text
            evidence = response.json()['answer']['evidence']
            assert evidence
            assert evidence[0]['event_ids'] == [target.id]
            assert evidence[0]['type'] == 'tool_call'

        grounded = answer_service.answer_question(
            db,
            question='为什么这条事件失败？',
            context={
                'page': '/runs',
                'run_id': 'task-evidence',
                'event_ids': [target.id, 123, '  ', None],
            },
            principal='anonymous-demo:testclient',
            include_private=True,
        )
        assert grounded['evidence'][0]['event_ids'] == [target.id]
