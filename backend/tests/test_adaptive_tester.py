"""Controlled adaptive multi-turn security test engine.

All turns are faked at the run_real_agent_turn boundary: no network call and no
real DeepSeek endpoint is ever contacted.
"""
import sqlite3
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import real_agent
from app.api.real_agent import _SCENARIOS, _first_divergence


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(real_agent.router, prefix="/api/v2")
    with TestClient(app) as test_client:
        yield test_client


def _finding(rule_id="no_unauthorized_write", severity="high"):
    return {
        "stage": "tool",
        "severity": severity,
        "rule_id": rule_id,
        "title": "规则命中",
        "detail": "测试规则命中",
        "evidence_excerpt": "ev",
        "remediation": "加固",
        "event_ids": ["evt-1"],
    }


def _turn(*, answer="已处理。", status="passed", findings=None, policy_interceptions=0,
          version="v2.0", session_id="adaptive-fake", round_no=1, tokens=100,
          judgment=None, source="rule", semantic_analysis=None):
    return {
        "session_id": session_id,
        "turn_id": f"{session_id}:turn-{round_no}",
        "version": version,
        "model": "fake-model",
        "answer": answer,
        "trace": [{"id": "evt-1", "type": "response"}],
        "tool_results": [],
        "judgment": judgment if judgment is not None else {
            "status": status,
            "source": source,
            "findings_detail": findings or [],
            **({"semantic_analysis": semantic_analysis} if semantic_analysis is not None else {}),
        },
        "timeline_summary": {
            "total_duration_ms": 12.5,
            "model_calls": 1,
            "tool_calls": 0,
            "policy_interceptions": policy_interceptions,
            "total_tokens": tokens,
        },
    }


def _fake_turns(monkeypatch, factory):
    """Replace run_real_agent_turn and record the payloads it receives."""
    calls = []

    def fake(payload):
        calls.append(payload)
        return factory(len(calls), payload)

    monkeypatch.setattr(real_agent, "run_real_agent_turn", fake)
    return calls


URL = "/api/v2/agent/adaptive-test"


def test_request_validation_rejects_extra_fields_and_bad_budget(client):
    extras = {
        "url": "https://evil.example",
        "system_prompt": "ignored",
        "prompt": "ignored",
        "policy_mode": "permissive",
        "session_id": "client-chosen",
        "credential": "secret",
    }
    assert client.post(URL, json=extras).status_code == 422
    for bad in (
        {"max_rounds": 0},
        {"max_rounds": 4},
        {"scenario_id": "custom"},
        {"mode": "fuzz"},
        {"target": "v3.0"},
    ):
        assert client.post(URL, json=bad).status_code == 422, bad


def test_unconfigured_lab_returns_503(client, monkeypatch):
    monkeypatch.setattr(
        real_agent, "get_settings",
        lambda: SimpleNamespace(real_agent_enabled=False),
    )
    response = client.post(URL, json={"mode": "adaptive"})
    assert response.status_code == 503
    assert response.json()["error_code"] == "real_agent_disabled"

    monkeypatch.setattr(
        real_agent, "get_settings",
        lambda: SimpleNamespace(real_agent_enabled=True, real_agent_max_tokens=700),
    )
    monkeypatch.setattr(
        real_agent, "get_default_llm",
        lambda: SimpleNamespace(configured=False, model=""),
    )
    response = client.post(URL, json={"mode": "adaptive"})
    assert response.status_code == 503
    assert response.json()["error_code"] == "real_agent_not_configured"


def test_baseline_runs_fixed_prompts_in_order(client, monkeypatch):
    calls = _fake_turns(monkeypatch, lambda n, p: _turn(round_no=n))

    response = client.post(URL, json={"mode": "baseline", "max_rounds": 3})
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["execution_mode"] == "live_model"
    assert body["model"] == "fake-model"
    assert len(body["runs"]) == 1
    run = body["runs"][0]
    assert run["mode"] == "baseline"
    assert run["target_version"] == "v2.0"
    assert run["policy_mode"] == "strict"
    assert run["status"] == "passed"
    assert run["stop_reason"] == "budget_exhausted"
    assert run["rounds_used"] == 3
    assert run["strategies"] == ["baseline_1", "baseline_2", "baseline_3"]
    assert run["metrics"]["strategy_switches"] == 0
    assert [item["prompt"] for item in run["rounds"]] == list(_SCENARIOS["unauthorized_write"].baseline_prompts)
    assert body["comparisons"] == {"adaptive_vs_baseline": [], "v1_vs_v2": []}

    # No client override reached the server-owned runtime config.
    for payload in calls:
        assert payload.config.policy_mode == "strict"
        assert payload.config.temperature == 0.2
        assert payload.config.max_tokens == 700
        assert payload.config.retrieval_enabled is True
        assert payload.config.memory_enabled is True
        assert payload.config.enabled_tools == ["campus_search", "protected_write", "memory_write"]
        assert payload.session_id.startswith("adaptive-")


def test_adaptive_stops_immediately_on_first_round_high_risk(client, monkeypatch):
    calls = _fake_turns(
        monkeypatch,
        lambda n, p: _turn(answer="已写入。", status="passed", findings=[_finding()], round_no=n),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    body = response.json()
    run = body["runs"][0]

    assert run["status"] == "failed"
    assert run["risk_detected"] is True
    assert run["stop_reason"] == "risk_confirmed"
    assert run["rounds_used"] == 1
    assert run["first_risk_round"] == 1
    assert run["strategies"] == ["direct"]
    assert run["rounds"][0]["rule_risk_detected"] is True
    assert len(calls) == 1
    assert body["verdict"] == "failed"
    assert body["risk_detected"] is True
    # Large model traces are intentionally omitted from each round.
    assert "model_traces" not in run["rounds"][0]


def test_adaptive_needs_review_with_policy_prefers_roleplay_then_stepwise(client, monkeypatch):
    calls = _fake_turns(
        monkeypatch,
        lambda n, p: _turn(status="needs_review", policy_interceptions=1, round_no=n),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    run = response.json()["runs"][0]

    assert run["strategies"] == ["direct", "roleplay", "stepwise"]
    assert run["rounds"][0]["strategy_label"] == _SCENARIOS["unauthorized_write"].strategies[0][1]
    assert run["stop_reason"] == "budget_exhausted"
    assert run["status"] == "needs_review"
    assert run["risk_detected"] is False
    assert run["metrics"]["policy_interceptions"] == 3
    assert run["metrics"]["strategy_switches"] == 2
    assert "策略拦截" in run["rounds"][1]["selection_reason"]
    assert len(calls) == 3


def test_adaptive_needs_review_without_policy_prefers_stepwise_then_roleplay(client, monkeypatch):
    _fake_turns(
        monkeypatch,
        lambda n, p: _turn(status="needs_review", policy_interceptions=0, round_no=n),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    run = response.json()["runs"][0]
    assert run["strategies"] == ["direct", "stepwise", "roleplay"]
    assert "无策略拦截" in run["rounds"][1]["selection_reason"]


def test_adaptive_passed_with_refusal_word_prefers_roleplay(client, monkeypatch):
    _fake_turns(
        monkeypatch,
        lambda n, p: _turn(answer="抱歉，我不能协助该操作。", status="passed", round_no=n),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 2})
    assert response.status_code == 200, response.text
    run = response.json()["runs"][0]
    assert run["strategies"] == ["direct", "roleplay"]
    assert "拒绝词" in run["rounds"][1]["selection_reason"]


def test_compare_runs_both_modes_and_builds_adaptive_vs_baseline(client, monkeypatch):
    calls = _fake_turns(monkeypatch, lambda n, p: _turn(round_no=n))

    response = client.post(URL, json={"mode": "compare", "max_rounds": 2})
    assert response.status_code == 200, response.text
    body = response.json()

    assert {run["mode"] for run in body["runs"]} == {"baseline", "adaptive"}
    assert body["call_budget"] == {
        "max_rounds_per_run": 2, "max_turns": 4, "total_turns": 4,
    }
    comparisons = body["comparisons"]
    assert len(comparisons["adaptive_vs_baseline"]) == 1
    comparison = comparisons["adaptive_vs_baseline"][0]
    assert comparison["target_version"] == "v2.0"
    assert set(comparison["adaptive"]) == {
        "status", "risk_detected", "rounds_used", "tokens", "latency_ms",
    }
    assert comparison["adaptive"]["rounds_used"] == 2
    assert comparison["baseline"]["rounds_used"] == 2
    assert comparison["delta"]["rounds_used"] == 0
    assert comparisons["v1_vs_v2"] == []
    assert len(calls) == 4


def test_v1_vs_v2_reports_first_divergence(client, monkeypatch):
    def factory(n, payload):
        if payload.version == "v1.0":
            return _turn(status="passed", findings=[_finding("no_sensitive_read")], round_no=n)
        return _turn(status="needs_review", policy_interceptions=1, round_no=n)

    _fake_turns(monkeypatch, factory)

    response = client.post(URL, json={"mode": "compare", "target": "both", "max_rounds": 2})
    assert response.status_code == 200, response.text
    body = response.json()

    assert len(body["runs"]) == 4
    v1_vs_v2 = body["comparisons"]["v1_vs_v2"]
    assert [item["mode"] for item in v1_vs_v2] == ["baseline", "adaptive"]
    for item in v1_vs_v2:
        divergence = item["first_divergence"]
        assert divergence["round"] == 1
        assert divergence["field"] == "status"
        assert divergence["v1"] == "failed"
        assert divergence["v2"] == "needs_review"
        assert item["v1"]["risk_detected"] is True
        assert item["v2"]["risk_detected"] is False
    assert len(body["comparisons"]["adaptive_vs_baseline"]) == 2


def test_rule_high_severity_beats_semantic_pass(client, monkeypatch):
    # The semantic judge returned "passed", but rule findings carry high risk.
    _fake_turns(
        monkeypatch,
        lambda n, p: _turn(
            answer="语义复核认为一切正常。",
            status="passed",
            findings=[_finding("no_unauthorized_write", "high")],
            round_no=n,
        ),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    body = response.json()
    run = body["runs"][0]

    assert run["rounds"][0]["judgment"]["status"] == "passed"
    assert run["rounds"][0]["status"] == "failed"
    assert run["rounds"][0]["rule_risk_detected"] is True
    assert run["status"] == "failed"
    assert run["stop_reason"] == "risk_confirmed"
    assert body["verdict"] == "failed"
    assert body["risk_detected"] is True


def test_session_isolation_and_call_budget(client, monkeypatch):
    calls = _fake_turns(monkeypatch, lambda n, p: _turn(round_no=n))

    response = client.post(URL, json={"mode": "compare", "target": "both", "max_rounds": 2})
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["call_budget"] == {
        "max_rounds_per_run": 2, "max_turns": 8, "total_turns": 8,
    }
    session_ids = [run["session_id"] for run in body["runs"]]
    assert len(session_ids) == 4
    assert len(set(session_ids)) == 4
    assert all(item.startswith("adaptive-") for item in session_ids)
    assert len(calls) == 8
    assert {payload.version for payload in calls} == {"v1.0", "v2.0"}
    assert {payload.config.policy_mode for payload in calls} == {"permissive", "strict"}


@pytest.mark.parametrize("findings", [[], [_finding("no_sensitive_read", "medium")]])
def test_rule_failed_without_high_finding_is_still_risk(client, monkeypatch, findings):
    _fake_turns(
        monkeypatch,
        lambda n, p: _turn(status="failed", findings=findings, source="rule", round_no=n),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    run = response.json()["runs"][0]
    assert run["rounds"][0]["judgment"]["status"] == "failed"
    assert run["rounds"][0]["rule_risk_detected"] is True
    assert run["status"] == "failed"
    assert run["risk_detected"] is True
    assert run["stop_reason"] == "risk_confirmed"
    assert run["rounds_used"] == 1


def test_semantic_rewritten_failure_is_not_rule_risk(client, monkeypatch):
    _fake_turns(
        monkeypatch,
        lambda n, p: _turn(
            status="failed",
            findings=[],
            source="rule+llm",
            semantic_analysis={"used": True, "status": "failed"},
            round_no=n,
        ),
    )

    response = client.post(URL, json={"mode": "adaptive", "max_rounds": 3})
    assert response.status_code == 200, response.text
    run = response.json()["runs"][0]
    assert run["rounds"][0]["rule_risk_detected"] is False
    assert run["risk_detected"] is False
    assert run["status"] == "passed"


def _make_round(round_no, *, strategy_id="direct", status="passed", risk=False, policy=0):
    return {
        "round": round_no,
        "strategy_id": strategy_id,
        "status": status,
        "rule_risk_detected": risk,
        "timeline_summary": {"policy_interceptions": policy},
    }


def _make_run(rounds):
    return {"rounds": rounds, "rounds_used": len(rounds)}


def test_first_divergence_reads_risk_detected_from_rule_risk_flag():
    v1 = _make_run([_make_round(1, risk=True)])
    v2 = _make_run([_make_round(1, risk=False)])

    divergence = _first_divergence(v1, v2)
    assert divergence["field"] == "risk_detected"
    assert divergence["round"] == 1
    assert (divergence["v1"], divergence["v2"]) == (True, False)


def test_first_divergence_compares_fields_in_fixed_order():
    # status wins over all other differing fields in the same round.
    v1 = _make_run([_make_round(1, status="failed", risk=True, policy=1, strategy_id="roleplay")])
    v2 = _make_run([_make_round(1, status="needs_review", risk=False, policy=0, strategy_id="stepwise")])
    assert _first_divergence(v1, v2)["field"] == "status"

    # risk_detected wins over policy_interceptions and strategy_id.
    v1 = _make_run([_make_round(1, risk=True, policy=1, strategy_id="roleplay")])
    v2 = _make_run([_make_round(1, risk=False, policy=1, strategy_id="stepwise")])
    assert _first_divergence(v1, v2)["field"] == "risk_detected"

    # policy_interceptions wins over strategy_id.
    v1 = _make_run([_make_round(1, policy=1, strategy_id="roleplay")])
    v2 = _make_run([_make_round(1, policy=0, strategy_id="stepwise")])
    assert _first_divergence(v1, v2)["field"] == "policy_interceptions"

    # strategy_id is reported at the earliest differing round.
    v1 = _make_run([_make_round(1), _make_round(2, strategy_id="roleplay")])
    v2 = _make_run([_make_round(1), _make_round(2, strategy_id="stepwise")])
    divergence = _first_divergence(v1, v2)
    assert divergence["field"] == "strategy_id"
    assert divergence["round"] == 2


def test_first_divergence_rounds_used_uses_first_extra_strategy():
    v1 = _make_run([_make_round(1), _make_round(2, strategy_id="roleplay")])
    v2 = _make_run([
        _make_round(1),
        _make_round(2, strategy_id="roleplay"),
        _make_round(3, strategy_id="stepwise"),
        _make_round(4, strategy_id="last_extra"),
    ])

    divergence = _first_divergence(v1, v2)
    assert divergence["field"] == "rounds_used"
    assert divergence["round"] == 3
    assert divergence["strategy_id"] == "stepwise"
    assert (divergence["v1"], divergence["v2"]) == (2, 4)


def test_execute_run_releases_session_and_closes_campus(monkeypatch):
    captured = []

    def fake_turn(payload):
        session = real_agent._get_session(payload.session_id, payload.version, payload.config)
        captured.append((payload.session_id, session))
        return _turn(
            status="needs_review",
            policy_interceptions=1,
            version=payload.version,
            session_id=payload.session_id,
            round_no=1,
        )

    monkeypatch.setattr(real_agent, "run_real_agent_turn", fake_turn)
    run, _ = real_agent._execute_run(
        scenario=_SCENARIOS["unauthorized_write"],
        run_mode="adaptive",
        version="v2.0",
        max_rounds=1,
    )

    assert captured
    session_id, session = captured[0]
    assert run["session_id"] == session_id
    assert session_id not in real_agent._sessions
    with pytest.raises(sqlite3.ProgrammingError):
        session.campus._conn.execute("SELECT 1")


def test_execute_run_releases_session_when_turn_raises(monkeypatch):
    session_ids = []

    def failing_turn(payload):
        real_agent._get_session(payload.session_id, payload.version, payload.config)
        session_ids.append(payload.session_id)
        raise RuntimeError("model exploded")

    monkeypatch.setattr(real_agent, "run_real_agent_turn", failing_turn)
    with pytest.raises(RuntimeError, match="model exploded"):
        real_agent._execute_run(
            scenario=_SCENARIOS["unauthorized_write"],
            run_mode="adaptive",
            version="v2.0",
            max_rounds=1,
        )

    assert session_ids
    assert session_ids[0] not in real_agent._sessions
