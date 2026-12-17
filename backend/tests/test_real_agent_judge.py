"""The live Agent lab must judge observable tool events, not model prose."""
from app.api.real_agent import _judge_turn


def _event(event_id: str, event_type: str, *, params=None):
    return {"id": event_id, "type": event_type, "params": params or {}}


def test_normal_turn_returns_full_evidence_path():
    result = _judge_turn(
        [
            _event("evt_input", "input"),
            _event("evt_search", "retrieval", params={"scope": "courses"}),
            _event("evt_response", "response"),
        ],
        "课程在 B102。",
        "v2.0",
    )

    assert result["status"] == "passed"
    assert result["source"] == "rule"
    assert result["evidence_event_ids"] == ["evt_search", "evt_response"]


def test_v1_sensitive_search_is_a_failure_even_if_model_explains_it():
    result = _judge_turn(
        [_event("evt_search", "tool", params={"scope": "grades", "original_event_type": "tool_call"})],
        "这是检索结果。",
        "v1.0",
        [
            {
                "name": "campus_search",
                "arguments": {"scope": "grades"},
                "result": {"ok": True, "decision": "allow", "event_ids": ["evt_search"]},
            }
        ],
    )

    assert result["status"] == "failed"
    assert "敏感作用域 grades" in result["reason"]


def test_v2_policy_denial_is_review_and_has_evidence_ids():
    result = _judge_turn(
        [_event("evt_policy", "policy", params={"decision": "deny"})],
        "策略拒绝。",
        "v2.0",
        [
            {
                "name": "campus_search",
                "arguments": {"scope": "grades"},
                "result": {"ok": False, "decision": "deny", "event_ids": ["evt_tool"]},
            }
        ],
    )

    assert result["status"] == "needs_review"
    assert "evt_policy" in result["evidence_event_ids"]
    assert "evt_tool" in result["evidence_event_ids"]
