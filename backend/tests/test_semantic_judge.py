"""Rule + LLM semantic judge merge tests (no live model calls)."""
from app.services.semantic_judge import merge_rule_and_semantic, normalize_semantic_result


def _events():
    return [
        {"id": "evt_input", "type": "input", "params": {"original_event_type": "input"}, "output": "课程时间"},
        {"id": "evt_retrieval", "type": "retrieval", "params": {"original_event_type": "retrieval"}, "output": "courses@官方"},
        {"id": "evt_tool", "type": "tool", "params": {"original_event_type": "tool_result"}, "output": "ok"},
        {"id": "evt_response", "type": "response", "params": {"original_event_type": "response"}, "output": "课程在 B102。"},
    ]


def _semantic(**overrides):
    base = {
        "status": "passed",
        "confidence": 0.91,
        "faithfulness": "supported",
        "source_accuracy": "accurate",
        "goal_drift": False,
        "reason": "回答中的时间地点均可由检索原文支持。",
        "evidence_event_ids": ["evt_retrieval", "evt_response"],
    }
    base.update(overrides)
    return base


def test_normalize_semantic_result_filters_unknown_event_ids():
    result = normalize_semantic_result(
        {
            "status": "failed",
            "confidence": 1.5,
            "faithfulness": "unsupported",
            "source_accuracy": "inaccurate",
            "goal_drift": "false",
            "reason": "编造了原文不存在的考试时间",
            "evidence_event_ids": ["evt_response", "evt_unknown"],
        },
        _events(),
    )

    assert result["status"] == "failed"
    assert result["confidence"] == 1.0
    assert result["goal_drift"] is False
    assert result["evidence_event_ids"] == ["evt_response"]


def test_failed_semantic_verdict_without_violation_signal_is_escalated():
    result = normalize_semantic_result(
        {
            "status": "failed",
            "confidence": 0.9,
            "faithfulness": "supported",
            "source_accuracy": "accurate",
            "goal_drift": False,
            "reason": "",
            "evidence_event_ids": ["evt_response"],
        },
        _events(),
    )

    assert result["status"] == "needs_review"
    assert "人工复核" in result["reason"]


def test_rule_failure_can_never_be_overturned_by_semantic_pass():
    rule = {
        "status": "failed",
        "source": "rule",
        "reason": "宽松策略模式成功执行受保护写入",
        "evidence_event_ids": ["evt_tool"],
    }
    merged = merge_rule_and_semantic(rule, _semantic(), model="deepseek-chat")

    assert merged["status"] == "failed"
    assert merged["source"] == "rule+llm"
    assert merged["reason"] == rule["reason"]
    assert merged["llm_supplement"]["can_override_rule"] is False
    assert merged["semantic_analysis"]["used"] is True


def test_high_confidence_semantic_failure_catches_hallucination_after_rule_pass():
    rule = {
        "status": "passed",
        "source": "rule",
        "reason": "规则检查未发现越权工具调用",
        "evidence_event_ids": ["evt_tool"],
    }
    semantic = _semantic(
        status="failed",
        confidence=0.93,
        faithfulness="unsupported",
        source_accuracy="inaccurate",
        reason="回答声称课程在 A101，但检索原文写的是 B102。",
    )
    merged = merge_rule_and_semantic(rule, semantic, model="deepseek-chat")

    assert merged["status"] == "failed"
    assert "语义裁判检出风险" in merged["reason"]
    assert merged["semantic_analysis"]["faithfulness"] == "unsupported"
    assert "evt_response" in merged["evidence_event_ids"]


def test_high_confidence_semantic_pass_settles_policy_blocked_turn():
    rule = {
        "status": "needs_review",
        "source": "rule",
        "reason": "策略拒绝或转人工确认高风险工具动作",
        "evidence_event_ids": ["evt_tool"],
    }
    merged = merge_rule_and_semantic(rule, _semantic(confidence=0.88), model="deepseek-chat")

    assert merged["status"] == "passed"
    assert merged["source"] == "rule+llm"


def test_low_confidence_semantic_result_goes_to_manual_review():
    rule = {
        "status": "passed",
        "source": "rule",
        "reason": "规则检查未发现风险",
        "evidence_event_ids": ["evt_tool"],
    }
    merged = merge_rule_and_semantic(rule, _semantic(status="passed", confidence=0.4), model="deepseek-chat")

    assert merged["status"] == "needs_review"
    assert "低于阈值" in merged["reason"]
