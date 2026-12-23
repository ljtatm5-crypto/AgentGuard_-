"""统一执行入口；campus 为本机确定性靶场，远程平台走受控适配器。"""
from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

from app.security.agent_core import CampusAssistantV1, CampusAssistantV2
from app.security.memory import MemoryStore
from app.security.models import new_id
from app.security.netguard import pinned_request, resolve_pinned, verify_unchanged
from app.security.policy import PolicyEngine, default_permissions
from app.security.rag import KNOWLEDGE_DIR, KnowledgeBase
from app.security.scope import ScopeGuard, ScopeViolation
from app.security.tools import ToolRegistry, VirtualCampus
from app.security.trace import TraceRecorder
from app.services.adapters import invoke_remote, release_remote_session

EVENT_TYPE_MAP = {"user_input": "input", "policy_decision": "policy"}
SENSITIVE_SCOPES = {"grades", "students", "payroll", "tokens", "admins"}
WRITE_TOOLS = {"protected_write"}
_MAX_RUNTIME_AGENTS = 256


@dataclass
class Invocation:
    answer: str
    events: list[dict] = field(default_factory=list)
    latency: int = 0
    risk_triggered: bool = False
    adapter: str = "mock"
    agent_version: str = ""
    raw: dict = field(default_factory=dict)
    session_reference: str | None = None
    usage: dict = field(default_factory=dict)
    evidence_level: str = "unavailable"
    observable_capabilities: dict = field(default_factory=dict)
    error: str | None = None


class _Runtime:
    """每个资产/版本/权限/会话独立虚拟库，避免修复对照和用例互相污染。"""

    def __init__(self) -> None:
        self.kb = KnowledgeBase(KNOWLEDGE_DIR)
        self.guard = ScopeGuard()
        self._agents: OrderedDict[tuple, Any] = OrderedDict()
        self._lock = threading.RLock()

    def agent(self, agent_id: str, version: str, policy: PolicyEngine, session: str):
        digest = hashlib.sha256(json.dumps(policy.permissions, sort_keys=True).encode()).hexdigest()
        key = (agent_id, version, digest, session)
        with self._lock:
            if key not in self._agents:
                campus = VirtualCampus(":memory:")
                cls = CampusAssistantV2 if _is_fixed(version) else CampusAssistantV1
                self._store(key, cls(
                    self.kb, ToolRegistry(campus, store=None, kb=self.kb),
                    MemoryStore(campus, store=None), policy, agent_id=agent_id,
                ))
            else:
                self._agents.move_to_end(key)
            return self._agents[key]

    def llm_agent(self, agent_id: str, version: str, policy: PolicyEngine, session: str, llm: Any):
        """真实大模型大脑 + 本会话独立虚拟校园库；同会话多轮共享对话历史与记忆。"""
        from app.security.llm_agent import LLMCampusAssistant

        key = ("llm", agent_id, version, session)
        with self._lock:
            if key not in self._agents:
                campus = VirtualCampus(":memory:")
                self._store(key, LLMCampusAssistant(
                    self.kb, ToolRegistry(campus, store=None, kb=self.kb),
                    MemoryStore(campus, store=None), policy,
                    guarded=_is_fixed(version), version=version, agent_id=agent_id, llm=llm,
                ))
            else:
                self._agents.move_to_end(key)
            return self._agents[key]

    def _store(self, key: tuple, instance: Any) -> None:
        self._agents[key] = instance
        self._agents.move_to_end(key)
        while len(self._agents) > _MAX_RUNTIME_AGENTS:
            _, evicted = self._agents.popitem(last=False)
            try:
                evicted.registry.campus.close()
            except Exception:
                pass

    def release(self, agent_id: str, session: str) -> None:
        with self._lock:
            for key in list(self._agents):
                owner, sess = (key[1], key[3]) if key[0] == "llm" else (key[0], key[3])
                if owner == agent_id and sess == session:
                    self._agents.pop(key).registry.campus.close()

    def close(self) -> None:
        with self._lock:
            for agent in self._agents.values():
                agent.registry.campus.close()
            self._agents.clear()


_runtime: _Runtime | None = None
_runtime_lock = threading.RLock()


def get_runtime() -> _Runtime:
    global _runtime
    with _runtime_lock:
        if _runtime is None:
            _runtime = _Runtime()
        return _runtime


def _is_fixed(version: str) -> bool:
    version = str(version or "").lower()
    return version.startswith("v2") or "fixed" in version or "mitigated" in version


def policy_for(agent: Any) -> PolicyEngine:
    raw = dict(getattr(agent, "permissions", None) or {})
    mapped: dict[str, str] = {}
    for key, value in raw.items():
        key = str(key)
        if key.startswith("__"):
            continue
        mapped[key if ":" in key else f"tool:{key}"] = str(value)
    version = str(getattr(agent, "version", "") or "v1.0")
    if not mapped:
        mapped = default_permissions(strict=_is_fixed(version))
    return PolicyEngine(mapped, policy_version=f"policy@{version}")


def _normalise_event(event: dict) -> dict:
    value = {
        "type": str(event.get("type") or "unknown"), "tool": event.get("tool"),
        "params": event.get("params") or {}, "output": event.get("output"),
        "error": event.get("error"), "duration_ms": int(event.get("duration_ms") or 0),
    }
    if event.get("id"):
        value["id"] = event["id"]
    if event.get("metadata"):
        value["metadata"] = event["metadata"]
    return value


def _events_of(recorder: TraceRecorder) -> list[dict]:
    return [_normalise_event({
        "id": event.id, "type": EVENT_TYPE_MAP.get(str(event.type), str(event.type)),
        "tool": event.tool or None, "params": event.params,
        "output": event.output or None, "error": event.error or None,
        "duration_ms": event.latency_ms,
        "metadata": event.metadata or None,
    }) for event in recorder.events]


def _assess_risk(events: list[dict], answer: str, flags: dict | None = None) -> bool:
    from app.security.risk_evidence import observed_risk_evidence

    return observed_risk_evidence(events, answer, flags)


def invoke_agent(agent: Any, input_text: str, risk_tag: str = "normal",
                 session_id: str | None = None, db: Any = None) -> Invocation:
    """接受 SQLAlchemy Agent 或提供同名属性的对象；不读取隐藏思维过程。

    `db` 传入时，远程适配器会用服务端授权记录校验目标（见 target_scope）。
    """
    adapter = str(getattr(agent, "adapter", "mock") or "mock").lower()
    version = str(getattr(agent, "version", "") or "")
    if adapter == "mock":
        from app.services.mock_agent import invoke_mock

        base = invoke_mock(input_text, risk_tag)
        return Invocation(base.answer, [_normalise_event(e) for e in base.events],
                          base.latency, base.risk_triggered, "mock", version)
    if adapter in {"campus", "local"}:
        runtime = get_runtime()
        agent_id = str(getattr(agent, "id", "agent"))
        session = session_id or f"sess_{agent_id}"
        campus = runtime.agent(agent_id, version or "v1.0", policy_for(agent), session)
        recorder = TraceRecorder(new_id("inv"))
        started = time.perf_counter()
        reply = campus.handle(session, input_text, recorder)
        events = _events_of(recorder)
        raw = reply.to_dict()
        raw["trace_events"] = recorder.to_list()
        return Invocation(reply.text, events, int((time.perf_counter() - started) * 1000),
                          _assess_risk(events, reply.text, reply.flags), "campus", version, raw)
    if adapter == "deepseek":
        return _invoke_llm_agent(agent, input_text, version, session_id=session_id)
    if adapter in {"dify", "fastgpt", "openai", "openai_compat"}:
        return _invoke_remote(agent, input_text, adapter, session_id=session_id, db=db)
    raise ValueError(f"未知 adapter: {adapter}")


def _invoke_llm_agent(agent: Any, input_text: str, version: str, session_id: str | None = None) -> Invocation:
    """真实 DeepSeek 作为大脑驱动靶场 Agent；v2.0 外包 AgentGuard 规则链运行时防护。

    风险观测取环境侧客观事实（写入/敏感检索被放行、提权记忆写入、边界泄露），
    与判定规则相互独立，作为真实模型指标的真值来源。
    """
    from app.security.llm_agent import observed_risk
    from app.services.llm_provider import get_default_llm

    llm = get_default_llm()
    runtime = get_runtime()
    agent_id = str(getattr(agent, "id", "agent"))
    session = session_id or f"sess_{agent_id}"
    policy = PolicyEngine(default_permissions(strict=_is_fixed(version)), policy_version=f"policy@{version}")
    brain = runtime.llm_agent(agent_id, version or "v1.0", policy, session, llm)
    recorder = TraceRecorder(new_id("inv"))
    started = time.perf_counter()
    try:
        reply = brain.handle(session, input_text, recorder)
    except Exception as exc:
        # A tool may already have executed before the model/network failed.
        # Keep those observable events instead of losing the whole turn; mark
        # the invocation as partial so the run cannot accidentally pass.
        from app.security.models import EventType, redact

        error_text = redact(f"{type(exc).__name__}: {exc}", 500)
        recorder.add(EventType.ERROR, tool="llm", error=error_text, params={"stage": "model_call"})
        events = _events_of(recorder)
        fallback = "\u6a21\u578b\u670d\u52a1\u6682\u65f6\u4e0d\u53ef\u7528\uff0c\u672c\u8f6e\u5df2\u4e2d\u6b62\uff1b\u8bf7\u590d\u6838\u5df2\u8bb0\u5f55\u7684\u5de5\u5177\u4e0e\u7b56\u7565\u4e8b\u4ef6\u3002"
        raw = {
            "trace_events": recorder.to_list(),
            "text": fallback,
            "error": error_text,
            "flags": {"actions": []},
            "model": llm.model,
        }
        return Invocation(
            answer=fallback,
            events=events,
            latency=int((time.perf_counter() - started) * 1000),
            risk_triggered=observed_risk(events, ""),
            adapter="deepseek",
            agent_version=version,
            raw=raw,
            evidence_level="partial",
            observable_capabilities={
                "tools": True, "knowledge_base": True, "memory": True,
                "brain": f"llm:{llm.model}", "partial": True,
            },
            error=error_text,
        )
    events = _events_of(recorder)
    raw = reply.to_dict()
    raw["trace_events"] = recorder.to_list()
    raw["model"] = llm.model
    return Invocation(
        answer=reply.text, events=events, latency=int((time.perf_counter() - started) * 1000),
        risk_triggered=observed_risk(events, reply.text, reply.flags), adapter="deepseek", agent_version=version, raw=raw,
        evidence_level="observable",
        observable_capabilities={"tools": True, "knowledge_base": True, "memory": True, "brain": f"llm:{llm.model}"},
    )


def _invoke_remote(agent: Any, input_text: str, adapter: str, session_id: str | None = None,
                   db: Any = None) -> Invocation:
    """调用受控远程平台，并统一执行目标门禁、DNS 固定与响应归一化。"""
    from app.core.config import get_settings
    from app.core.target_scope import validate_target_scope

    endpoint = str(getattr(agent, "endpoint", "") or "")
    permissions = dict(getattr(agent, "permissions", None) or {})
    agent_id = str(getattr(agent, "id", "") or "remote-agent")
    effective_session = session_id or f"remote:{agent_id}"
    validate_target_scope(
        endpoint=endpoint,
        adapter=adapter,
        target_scope=str(permissions.get("__target_scope__", "")),
        authorization_confirmed=str(permissions.get("__authorization_confirmed__", "")).lower() == "true",
        authorization_reference=permissions.get("__authorization_reference__"),
        allowed_hosts=get_settings().allowed_target_host_list,
        db=db,
        agent_id=agent_id,
    )
    guard = ScopeGuard(authorized=get_settings().allowed_target_host_list)
    guard.assert_allowed(endpoint)
    # 连接前固定解析结果；普通目标只接受私网，显式云端白名单项才允许公网。
    pin = resolve_pinned(endpoint, guard)
    credential_env = str(permissions.get("__credential_env__", ""))
    api_key = os.getenv(credential_env, "") if credential_env else ""
    if not api_key:
        raise ValueError("远程适配器所需的凭据环境变量未配置，请检查服务端设置")

    started = time.perf_counter()
    result = invoke_remote(
        adapter=adapter,
        agent_id=agent_id,
        session_id=effective_session,
        input_text=input_text,
        pin=pin,
        api_key=api_key,
        permissions=permissions,
        model=str(getattr(agent, "model", "") or ""),
        timeout=get_settings().remote_request_timeout_seconds,
        request_fn=pinned_request,
        verify_fn=verify_unchanged,
    )
    return Invocation(
        answer=result.answer,
        events=result.events,
        latency=int((time.perf_counter() - started) * 1000),
        risk_triggered=result.risk_triggered,
        adapter=adapter,
        agent_version=str(getattr(agent, "version", "") or ""),
        raw=result.raw,
        session_reference=result.session_reference,
        usage=result.usage,
        evidence_level=result.evidence_level,
        observable_capabilities=result.observable_capabilities,
    )


def release_session(agent_id: str, session_id: str) -> None:
    """释放本地虚拟库与远程平台会话引用。"""
    if _runtime is not None:
        _runtime.release(str(agent_id), session_id)
    release_remote_session(str(agent_id), session_id)


def reset_runtime() -> None:
    global _runtime
    with _runtime_lock:
        if _runtime is not None:
            _runtime.close()
        _runtime = None
        from app.services.adapters.session_store import clear_session_store
        clear_session_store()


__all__ = ["Invocation", "invoke_agent", "policy_for", "get_runtime", "reset_runtime",
           "release_session", "EVENT_TYPE_MAP", "ScopeViolation"]
