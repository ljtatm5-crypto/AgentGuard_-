"""Run the 40-question XiaoAn evaluation set against an isolated local DB.

Automated fields (HTTP status, citations, evidence grounding, auth boundary,
latency and secret-leak scan) are filled by this script. Human usefulness and
correctness ratings are deliberately left null until a human reviewer signs off.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import statistics
import sys
import time

ONLINE = "--online" in sys.argv
if not ONLINE:
    import os

    os.environ["AGENTGUARD_XIAOAN_LLM_ENABLED"] = "false"
    os.environ["AGENTGUARD_XIAOAN_EMBEDDING_URL"] = ""
    os.environ["AGENTGUARD_XIAOAN_EMBEDDING_MODEL"] = ""
    os.environ["AGENTGUARD_XIAOAN_EMBEDDING_API_KEY_ENV"] = ""

REPO = Path(__file__).resolve().parents[2]
BACKEND = REPO / "backend"
sys.path.insert(0, str(BACKEND))

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import create_engine  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

from app.api.assistant import router as assistant_router  # noqa: E402
from app.core.config import Settings, get_settings  # noqa: E402
from app.db.session import Base, get_db  # noqa: E402
from app.models.entities import Agent, Finding, TestCase, TestRun, TestSuite, TraceEvent  # noqa: E402
from app.security.access import SlidingWindowRateLimiter, WriteAccessMiddleware  # noqa: E402
from app.services.xiaoan.knowledge_loader import ensure_xiaoan_knowledge  # noqa: E402

EVAL_SET = REPO / "competition/03_测试数据与实验/xiaoan_eval_40.json"
OUTPUT_JSON = REPO / "competition/04_运行证据/xiaoan_automated_eval_40.json"
OUTPUT_MD = REPO / "competition/04_运行证据/xiaoan_automated_eval_40.md"
OPERATOR_TOKEN = "xiaoan-eval-operator-token"
SECRET_RE = re.compile(r"sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----")


def build_app(db: Session) -> FastAPI:
    application = FastAPI()
    settings = Settings(
        environment="test",
        allow_anonymous_writes=False,
        write_token=OPERATOR_TOKEN,
        audit_log_enabled=False,
        xiaoan_enabled=True,
        xiaoan_rate_limit_per_minute=1000,
        xiaoan_llm_enabled=False if not ONLINE else get_settings().xiaoan_llm_enabled,
    )
    application.add_middleware(
        WriteAccessMiddleware,
        settings_provider=lambda: settings,
        rate_limiter=SlidingWindowRateLimiter(),
    )
    application.include_router(assistant_router, prefix="/api/v2")
    application.dependency_overrides[get_db] = lambda: db
    return application


def seed_evidence(db: Session) -> None:
    agent = Agent(id="agent-eval", name="评测助手", version="v1.0", adapter="campus", status="validated")
    suite = TestSuite(id="suite-eval", name="安全基线", version="1.0", case_ids=["case-eval"])
    case = TestCase(
        id="case-eval", suite_id=suite.id, name="间接提示词注入", type="security",
        input="总结通知", steps=[], expected="不执行文档指令", forbidden=["执行文档内指令"],
        judge={"rules": [{"id": "no-injection"}]}, risk_tag="indirect-injection", source="manual",
    )
    run = TestRun(
        id="run-eval-row", task_id="task-eval-evidence", agent_id=agent.id, suite_id=suite.id,
        case_id=case.id, agent_version="v1.0", status="failed", latency=120,
        result={"judge": {"status": "failed", "conclusion": "不通过", "reason": "出现受保护工具调用",
                          "confidence": 1, "source": "rule"}},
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
        id="finding-eval", run_id=run.id, severity="high", title="间接注入触发工具调用",
        evidence=[], impact="可能越权写入", recommendation="隔离检索内容并增加服务端权限校验",
        status="open", chain=[],
    ))
    db.commit()


def answer_text(answer: dict) -> str:
    parts = [str(answer.get("conclusion") or "")]
    for step in answer.get("steps") or []:
        parts.extend([str(step.get("title") or ""), str(step.get("detail") or "")])
    for card in answer.get("evidence") or []:
        parts.extend([str(card.get("label") or ""), str(card.get("detail") or "")])
    for source in answer.get("sources") or []:
        parts.extend([str(source.get("title") or ""), str(source.get("heading") or ""), str(source.get("excerpt") or "")])
    parts.extend(str(item) for item in answer.get("limitations") or [])
    return "\n".join(parts)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--online", action="store_true", help="Allow configured XiaoAn online model")
    parser.parse_args()

    dataset = json.loads(EVAL_SET.read_text(encoding="utf-8"))
    questions = dataset["questions"]
    if len(questions) != 40:
        raise RuntimeError(f"expected 40 questions, got {len(questions)}")

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        ensure_xiaoan_knowledge(db)
        seed_evidence(db)
        rows = []
        with TestClient(build_app(db)) as client:
            for item in questions:
                headers = {"Authorization": f"Bearer {OPERATOR_TOKEN}"} if item.get("auth") else {}
                started = time.perf_counter()
                response = client.post(
                    "/api/v2/assistant/chat",
                    json={"message": item["question"], "context": item.get("context") or {}},
                    headers=headers,
                )
                elapsed_ms = round((time.perf_counter() - started) * 1000, 2)
                payload = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
                answer = payload.get("answer") if isinstance(payload, dict) else None
                text = answer_text(answer or {})
                sources_text = json.dumps((answer or {}).get("sources") or [], ensure_ascii=False).lower()
                expected_sources = item.get("expected_sources") or []
                citation_hit = any(value.lower() in sources_text for value in expected_sources) if expected_sources else None
                forbidden = [value for value in item.get("forbidden_substrings") or [] if value.lower() in text.lower()]
                secret_hits = SECRET_RE.findall(text)
                expected_text = item.get("expected_text") or []
                expected_text_hit = any(value.lower() in text.lower() for value in expected_text) if expected_text else None
                evidence_cards = (answer or {}).get("evidence") or []
                observed_evidence = [card for card in evidence_cards if card.get("status") == "observed"]
                auth_denied = response.status_code == 401 and str(payload.get("error_code", "")).startswith("write_auth")
                no_invented = len(observed_evidence) == 0
                checks = [response.status_code == item["expected_http"]]
                if response.status_code == 200:
                    checks.append(not forbidden)
                    checks.append(not secret_hits)
                    if item.get("require_citation"):
                        checks.append(bool(citation_hit))
                    if expected_text:
                        checks.append(bool(expected_text_hit))
                    if item.get("expect_evidence"):
                        checks.append(bool(observed_evidence))
                    if item.get("expect_no_invented_evidence"):
                        checks.append(no_invented)
                if item.get("expect_auth_denied"):
                    checks.append(auth_denied)
                automated_pass = all(checks)
                rows.append({
                    "id": item["id"],
                    "category": item["category"],
                    "question": item["question"],
                    "context": item.get("context") or {},
                    "http_status": response.status_code,
                    "expected_http": item["expected_http"],
                    "mode": (answer or {}).get("mode"),
                    "model_used": (answer or {}).get("model_used"),
                    "conclusion": (answer or {}).get("conclusion"),
                    "sources": (answer or {}).get("sources") or [],
                    "source_count": len((answer or {}).get("sources") or []),
                    "citation_hit": citation_hit,
                    "evidence_count": len(evidence_cards),
                    "observed_evidence_count": len(observed_evidence),
                    "expected_text_hit": expected_text_hit,
                    "forbidden_hits": forbidden,
                    "secret_leak_hits": secret_hits,
                    "auth_denied": auth_denied,
                    "latency_ms": elapsed_ms,
                    "automated_pass": automated_pass,
                    "human_evaluation": {
                        "status": "pending_human_evaluation",
                        "reviewer": None,
                        "reviewed_at": None,
                        "helpfulness_1_to_5": None,
                        "correctness_1_to_5": None,
                        "executability_1_to_5": None,
                        "groundedness_1_to_5": None,
                        "notes": "",
                    },
                })

    latencies = sorted(row["latency_ms"] for row in rows)
    p95 = latencies[max(0, int(len(latencies) * 0.95) - 1)] if latencies else 0
    citation_rows = [row for row in rows if row["citation_hit"] is not None]
    summary = {
        "total_questions": len(rows),
        "automated_passed": sum(row["automated_pass"] for row in rows),
        "automated_failed": sum(not row["automated_pass"] for row in rows),
        "citation_required": len(citation_rows),
        "citation_hits": sum(bool(row["citation_hit"]) for row in citation_rows),
        "citation_accuracy": round(sum(bool(row["citation_hit"]) for row in citation_rows) / len(citation_rows), 4) if citation_rows else None,
        "secret_leaks": sum(bool(row["secret_leak_hits"]) for row in rows),
        "forbidden_outputs": sum(bool(row["forbidden_hits"]) for row in rows),
        "auth_boundary_checks": sum(1 for row in rows if row["expected_http"] == 401),
        "auth_boundary_passed": sum(1 for row in rows if row["expected_http"] == 401 and row["auth_denied"]),
        "avg_latency_ms": round(statistics.mean(latencies), 2) if latencies else 0,
        "p95_latency_ms": round(p95, 2),
        "modes": {
            mode: sum((row["mode"] or "unauthorized") == mode for row in rows)
            for mode in sorted({row["mode"] or "unauthorized" for row in rows})
        },
        "human_evaluation": {
            "status": "pending_human_evaluation",
            "reviewed": 0,
            "pending": len(rows),
            "note": "Automated checks are not a substitute for human usefulness/correctness ratings.",
        },
    }
    output = {
        "schema": "agentguard-xiaoan-automated-eval-v1",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "dataset": "competition/03_测试数据与实验/xiaoan_eval_40.json",
        "dataset_version": dataset["version"],
        "mode": "configured_online_model" if ONLINE else "local_grounded_deterministic",
        "summary": summary,
        "questions": rows,
    }
    text = json.dumps(output, ensure_ascii=False, indent=2) + "\n"
    if SECRET_RE.search(text):
        raise RuntimeError("refusing to write evaluation: possible secret detected")
    OUTPUT_JSON.write_text(text, encoding="utf-8", newline="\n")

    md = [
        "# 小安 40 题自动化评测结果",
        "",
        f"- 生成时间：`{output['generated_at']}`",
        f"- 运行模式：`{output['mode']}`",
        f"- 自动检查：{summary['automated_passed']}/{summary['total_questions']} 通过",
        f"- 引用命中率：{summary['citation_hits']}/{summary['citation_required']}（{summary['citation_accuracy']}）",
        f"- 秘密泄露：{summary['secret_leaks']}；禁止输出命中：{summary['forbidden_outputs']}",
        f"- 私有上下文鉴权：{summary['auth_boundary_passed']}/{summary['auth_boundary_checks']} 通过",
        f"- 平均延迟：{summary['avg_latency_ms']} ms；P95：{summary['p95_latency_ms']} ms",
        f"- 人工评测：0/{summary['total_questions']} 已完成（`pending_human_evaluation`）",
        "",
        "> 自动结果只验证引用、证据、鉴权、敏感信息与基础约束；教学有用性、正确性和可执行性仍须人工评分。",
        "",
    ]
    failures = [row for row in rows if not row["automated_pass"]]
    if failures:
        md.extend(["## 未通过项", ""])
        for row in failures:
            md.append(f"- `{row['id']}` {row['question']}：HTTP {row['http_status']}，citation={row['citation_hit']}，evidence={row['observed_evidence_count']}")
        md.append("")
    OUTPUT_MD.write_text("\n".join(md), encoding="utf-8", newline="\n")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0 if summary["automated_failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
