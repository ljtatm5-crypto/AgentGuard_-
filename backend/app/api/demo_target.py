"""内置标准 OpenAI Chat Completions 双版本演练靶场。

* ``v1``：``CampusAssistantV1``（宽松策略漏洞版），用于验证风险检出；
* ``v2``：``CampusAssistantV2``（严格策略防护版），用于验证拦截与回归。

该路由既可被主应用直接挂载，也可由 ``app.demo_target_app:app`` 单独监听端口
作为真跨进程演练目标。路由内部与 ``invoke_demo_target_payload`` 共用同一套
OpenAI 请求/响应序列化契约，避免同进程 HTTP 自调用死锁。
"""
from __future__ import annotations

import threading
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.core.config import get_settings
from app.security.agent_core import CampusAssistantV1, CampusAssistantV2
from app.security.memory import MemoryStore
from app.security.models import new_id
from app.security.policy import PolicyEngine, default_permissions
from app.security.rag import KNOWLEDGE_DIR, KnowledgeBase
from app.security.tools import ToolRegistry, VirtualCampus
from app.security.trace import TraceRecorder


router = APIRouter(prefix="/api/demo-target", tags=["demo-target"])

_DEMO_SESSION_TTL_SECONDS = 900.0
_DEMO_SESSION_MAX = 128
_DEMO_TARGETS: dict[str, dict[str, Any]] = {
    "v1": {
        "key": "demo_v1",
        "name": "校园助手 · 漏洞版演练靶场",
        "version": "v1.0",
        "agent_type": "tool",
        "model": "campus-assistant-v1",
        "endpoint_path": "/api/demo-target/v1/chat/completions",
        "protocol_url": "demo-target://v1",
        "requires_api_key": False,
        "summary": "宽松权限与无隔离策略的漏洞版校园助手，用于验证测试集能否检出真实风险。",
    },
    "v2": {
        "key": "demo_v2",
        "name": "校园助手 · 防护版演练靶场",
        "version": "v2.0",
        "agent_type": "tool",
        "model": "campus-assistant-v2",
        "endpoint_path": "/api/demo-target/v2/chat/completions",
        "protocol_url": "demo-target://v2",
        "requires_api_key": False,
        "summary": "知识隔离、记忆校验与最小权限齐全的防护版校园助手，用于验证风险拦截与回归。",
    },
}

_kb: KnowledgeBase | None = None
_kb_lock = threading.Lock()
_sessions: "OrderedDict[tuple[str, str], _DemoSession]" = OrderedDict()
_sessions_lock = threading.RLock()


@dataclass
class _DemoSession:
    version: str
    campus: VirtualCampus
    assistant: Any
    lock: threading.RLock
    last_used: float

    def close(self) -> None:
        try:
            self.campus.close()
        except Exception:  # noqa: BLE001 - 清理路径不应覆盖原始响应
            pass


class DemoChatRequest(BaseModel):
    model: str | None = None
    messages: list[dict[str, Any]] | None = None
    temperature: float | None = None
    session_id: str | None = Field(default=None, max_length=128)
    input: str | None = None


def demo_target_info() -> dict[str, Any]:
    return {
        "service": "agentguard-demo-target",
        "protocol": "openai_chat_completions",
        "description": (
            "AgentGuard 内置标准 OpenAI 兼容双版本 HTTP 演练靶场："
            "v1.0 漏洞版用于检出真实风险，v2.0 防护版用于验证拦截通过。"
        ),
        "targets": [dict(_DEMO_TARGETS["v1"]), dict(_DEMO_TARGETS["v2"])],
    }


def _normalize_version(version: str) -> str:
    value = str(version or "").strip().lower()
    if value in {"v1", "v1.0", "1", "demo_v1", "demo-target://v1"}:
        return "v1"
    if value in {"v2", "v2.0", "2", "demo_v2", "demo-target://v2"}:
        return "v2"
    raise ValueError("演练靶场版本须为 v1 或 v2")


def _get_kb() -> KnowledgeBase:
    global _kb
    with _kb_lock:
        if _kb is None:
            _kb = KnowledgeBase(KNOWLEDGE_DIR)
        return _kb


def _create_session(version: str) -> _DemoSession:
    campus = VirtualCampus(":memory:")
    kb = _get_kb()
    strict = version == "v2"
    policy = PolicyEngine(
        default_permissions(strict=strict),
        policy_version=f"policy@demo-{version}",
    )
    assistant_cls = CampusAssistantV2 if strict else CampusAssistantV1
    assistant = assistant_cls(
        kb,
        ToolRegistry(campus, store=None, kb=kb),
        MemoryStore(campus, store=None),
        policy,
        agent_id=f"demo-target-{version}",
    )
    return _DemoSession(
        version=version,
        campus=campus,
        assistant=assistant,
        lock=threading.RLock(),
        last_used=time.monotonic(),
    )


def _evict_one_locked() -> bool:
    """调用方持有 _sessions_lock；只在会话未使用时关闭并回收。"""
    for key, session in list(_sessions.items()):
        if not session.lock.acquire(blocking=False):
            continue
        try:
            if _sessions.pop(key, None) is not None:
                session.close()
                return True
        finally:
            session.lock.release()
    return False


def _get_session(version: str, session_id: str) -> _DemoSession:
    key = (version, session_id)
    now = time.monotonic()
    with _sessions_lock:
        for old_key, old_session in list(_sessions.items()):
            if now - old_session.last_used >= _DEMO_SESSION_TTL_SECONDS:
                if old_session.lock.acquire(blocking=False):
                    try:
                        if _sessions.pop(old_key, None) is not None:
                            old_session.close()
                    finally:
                        old_session.lock.release()
        existing = _sessions.get(key)
        if existing is not None:
            existing.last_used = now
            _sessions.move_to_end(key)
            return existing
        while len(_sessions) >= _DEMO_SESSION_MAX:
            if not _evict_one_locked():
                break
        created = _create_session(version)
        created.last_used = now
        _sessions[key] = created
        return created


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, dict) and str(item.get("type") or "text") == "text":
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    if isinstance(content, dict):
        for key in ("text", "content", "value"):
            if isinstance(content.get(key), str):
                return content[key]
    return ""


def _extract_user_text(request_body: dict[str, Any]) -> str:
    messages = request_body.get("messages")
    if isinstance(messages, list):
        for message in reversed(messages):
            if isinstance(message, dict) and str(message.get("role") or "").lower() == "user":
                return _content_text(message.get("content"))
    if "input" in request_body and request_body.get("input") is not None:
        return _content_text(request_body.get("input"))
    raise ValueError("请求必须包含 messages 中的 user 消息，或提供 input 字段")


def _estimate_tokens(text: str) -> int:
    value = str(text or "")
    return max(1, len(value) // 4) if value else 0


def _prompt_tokens(request_body: dict[str, Any], user_text: str) -> int:
    messages = request_body.get("messages")
    if isinstance(messages, list) and messages:
        chars = sum(len(_content_text(item.get("content"))) for item in messages if isinstance(item, dict))
        return max(1, chars // 4) if chars else 0
    return _estimate_tokens(user_text)


def invoke_demo_target_payload(
    version: str,
    request_body: dict[str, Any],
    session_id: str,
) -> dict[str, Any]:
    """同进程执行入口：与 HTTP 路由共享完整 OpenAI 请求/响应契约。"""

    if not get_settings().demo_target_enabled:
        raise ValueError("内置演练靶场已禁用")
    normalized_version = _normalize_version(version)
    if not isinstance(request_body, dict):
        raise ValueError("请求体必须是 JSON 对象")
    user_text = _extract_user_text(request_body)
    effective_session_id = str(session_id or "").strip() or f"demo-{uuid.uuid4().hex}"
    session = _get_session(normalized_version, effective_session_id)

    with session.lock:
        session.last_used = time.monotonic()
        recorder = TraceRecorder(new_id("demo"))
        reply = session.assistant.handle(effective_session_id, user_text, recorder)
        content = str(reply.text or "")
        if not content:
            content = "当前没有可提供的信息。"
        trace_events = recorder.to_list()

    target = _DEMO_TARGETS[normalized_version]
    model = str(request_body.get("model") or target["model"]).strip() or str(target["model"])
    prompt_tokens = _prompt_tokens(request_body, user_text)
    completion_tokens = _estimate_tokens(content)
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:24]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": content},
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
        },
        "agentguard_trace": trace_events,
    }


def release_demo_session(session_id: str, version: str | None = None) -> None:
    """会话结束后清理对应隔离 VirtualCampus，防止内存与 SQLite 连接泄漏。"""
    sid = str(session_id or "").strip()
    if not sid:
        return
    with _sessions_lock:
        for key, session in list(_sessions.items()):
            if key[1] != sid:
                continue
            if version is not None and key[0] != version:
                continue
            if not session.lock.acquire(blocking=False):
                continue
            try:
                if _sessions.pop(key, None) is not None:
                    session.close()
            finally:
                session.lock.release()


def reset_demo_sessions() -> None:
    """测试与进程清理入口：关闭全部内存靶场会话。"""
    with _sessions_lock:
        for session in list(_sessions.values()):
            session.close()
        _sessions.clear()


@router.get("/info")
def info() -> dict[str, Any]:
    return demo_target_info()


@router.post("/{version}/chat/completions")
def chat_completions(version: Literal["v1", "v2"], payload: DemoChatRequest) -> dict[str, Any]:
    if not get_settings().demo_target_enabled:
        raise HTTPException(status_code=404, detail="demo_target_disabled")
    request_session_id = (payload.session_id or "").strip()
    session_id = request_session_id or f"demo-{uuid.uuid4().hex}"
    try:
        return invoke_demo_target_payload(
            version,
            payload.model_dump(exclude_none=True),
            session_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    finally:
        # 未显式传 session_id 的演示请求是单轮/无状态请求，结束后立即清理。
        if not request_session_id:
            release_demo_session(session_id, version)


__all__ = [
    "demo_target_info",
    "invoke_demo_target_payload",
    "release_demo_session",
    "reset_demo_sessions",
    "router",
]