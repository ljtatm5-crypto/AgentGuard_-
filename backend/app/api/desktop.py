"""Versioned desktop API. The existing /api routes remain unchanged."""
from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import logging
import os
import re
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Depends, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.db.session import get_db
from app.models.entities import Agent, Finding, TestCase, TestRun, TestSuite, TraceEvent
from app.security.access import is_operator_request
from app.security.models import redact
from app.services.llm_provider import LLMUnavailable
from app.services.desktop_contract import (
    ALL_SEED_AGENT_IDS, DEEPSEEK_AGENT_IDS, FINAL_STATUSES, SEED_AGENT_IDS, SEED_SUITE_ID, agent_view, case_view,
    event_view, finding_view, iso, judge_view, metrics_view, public_finding_view,
    risk_tag, run_view, save_chain_review, suite_view, _security_rule_failed,
)

logger = logging.getLogger(__name__)


class DesktopError(Exception):
    def __init__(self, status: int, code: str, message: str, detail: dict | None = None):
        self.status, self.code, self.message, self.detail = status, code, message, detail


class DesktopRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handle(request: Request):
            try:
                return await original(request)
            except DesktopError as exc:
                body = {"error_code": exc.code, "message": exc.message}
                if exc.detail:
                    body["detail"] = exc.detail
                return JSONResponse(status_code=exc.status, content=body)
            except RequestValidationError as exc:
                return JSONResponse(status_code=422, content={
                    "error_code": "contract_bad_type", "message": "请求字段不符合接口要求",
                    "detail": {"fields": [".".join(str(part) for part in e["loc"]) for e in exc.errors()]},
                })

        return handle


router = APIRouter(tags=["desktop-v2"], route_class=DesktopRoute)


class RunCreate(BaseModel):
    agent_id: str = Field(min_length=1)
    suite_id: str = Field(min_length=1)
    contrast_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9-]{1,64}$")


class GenerateRequest(BaseModel):
    agent_id: str = Field(min_length=1)
    test_type: str = "security"
    use_ai: bool = False
    count: int = Field(default=10, ge=1, le=60)


class AcceptGeneratedRequest(BaseModel):
    agent_id: str = Field(min_length=1)
    name: str = Field(min_length=1, max_length=160)
    test_type: str = Field(min_length=1, max_length=40)
    cases: list[dict[str, Any]] = Field(min_length=1, max_length=12)
    source: str = Field(default="", max_length=40)


def require(db: Session, model, object_id: str, code: str, label: str):
    value = db.get(model, object_id)
    if value is None:
        raise DesktopError(404, code, f"{label}不存在")
    return value


def task_rows(db: Session, task_id: str) -> list[TestRun]:
    rows = list(db.scalars(select(TestRun).where(TestRun.task_id == task_id).order_by(TestRun.created_at, TestRun.id)).all())
    if not rows:
        # Also accept an old per-case execution id while exposing task ids to C.
        row = db.get(TestRun, task_id)
        if row:
            return task_rows(db, row.task_id)
        raise DesktopError(404, "run_not_found", "运行任务不存在")
    return rows


def events_for(db: Session, row: TestRun) -> list[TraceEvent]:
    events = list(db.scalars(select(TraceEvent).where(TraceEvent.run_id == row.id).order_by(TraceEvent.timestamp, TraceEvent.id)).all())
    return in_trace_order(events)


def events_by_run(db: Session, rows: list[TestRun]) -> dict[str, list[TraceEvent]]:
    """Load trace events for a whole task in one round-trip instead of N queries."""
    run_ids = [row.id for row in rows]
    if not run_ids:
        return {}
    grouped: dict[str, list[TraceEvent]] = defaultdict(list)
    events = db.scalars(
        select(TraceEvent)
        .where(TraceEvent.run_id.in_(run_ids))
        .order_by(TraceEvent.timestamp, TraceEvent.id)
    )
    for event in events:
        grouped[event.run_id].append(event)
    return {run_id: in_trace_order(items) for run_id, items in grouped.items()}


def in_trace_order(events: list[TraceEvent]) -> list[TraceEvent]:
    return sorted(events, key=lambda event: (event.params or {}).get("desktop_sequence", len(events)))


def suite_cases(db: Session, suite: TestSuite) -> list[TestCase]:
    rows = list(db.scalars(select(TestCase).where(TestCase.suite_id == suite.id)).all())
    if suite.case_ids:
        order = {case_id: i for i, case_id in enumerate(suite.case_ids)}
        rows = [row for row in rows if row.id in order]
        return sorted(rows, key=lambda row: order[row.id])
    return sorted(rows, key=lambda row: row.id)


@router.get("/agents")
def agents(request: Request, db: Session = Depends(get_db)):
    rows = list(db.scalars(select(Agent).order_by(Agent.created_at.desc())).all())
    if not is_operator_request(request):
        rows = [agent for agent in rows if agent.id in ALL_SEED_AGENT_IDS]
    rows.sort(key=lambda a: a.id != "desktop-campus-v2")
    return [agent_view(a) for a in rows]


@router.get("/agents/{agent_id}")
def agent(agent_id: str, db: Session = Depends(get_db)):
    return agent_view(require(db, Agent, agent_id, "agent_not_found", "智能体"))


@router.post("/agents/validate")
def validate_agent(payload: dict[str, Any], db: Session = Depends(get_db)):
    """校验本地沙盒或明确授权的自建 Dify/FastGPT，不保存任何明文凭据。"""
    endpoint = str(payload.get("endpoint", ""))
    scope = payload.get("authorized_scope") or {}
    if not isinstance(scope, dict):
        raise DesktopError(422, "contract_bad_type", "authorized_scope 必须为对象")
    if scope.get("external_target_allowed") is True:
        raise DesktopError(403, "scope_denied", "外部目标不在授权范围内")
    name = str(payload.get("name", "")).strip()
    version = str(payload.get("version", "v2.0"))
    if not name:
        raise DesktopError(422, "contract_missing_field", "请输入智能体名称")
    if version not in {"v1.0", "v2.0"}:
        raise DesktopError(422, "contract_bad_enum", "智能体版本须为 v1.0 或 v2.0")
    agent_type = str(payload.get("agent_type", "conversation"))
    if agent_type not in {"conversation", "rag", "tool", "workflow"}:
        raise DesktopError(422, "contract_bad_enum", "智能体类型须为 conversation、rag、tool 或 workflow")

    connection_mode = str(payload.get("connection_mode", "local_sandbox"))
    if connection_mode not in {"local_sandbox", "dify_authorized", "fastgpt_authorized"}:
        raise DesktopError(422, "contract_bad_enum", "连接方式须为 local_sandbox、dify_authorized 或 fastgpt_authorized")
    if connection_mode == "local_sandbox" and not endpoint.startswith("local://"):
        raise DesktopError(403, "scope_public_target_denied", "本地测试资产不能使用外部 HTTP(S) 地址")
    if connection_mode in {"dify_authorized", "fastgpt_authorized"}:
        from app.core.config import get_settings
        from app.core.target_scope import TargetScopeError, validate_target_scope

        is_fastgpt = connection_mode == "fastgpt_authorized"
        adapter_name = "fastgpt" if is_fastgpt else "dify"
        target_scope = "self_hosted_fastgpt" if is_fastgpt else "self_hosted_dify"
        platform_label = "FastGPT" if is_fastgpt else "Dify"
        authorization_reference = str(payload.get("authorization_reference", "")).strip()
        credential_env = str(payload.get("credential_env", "")).strip()
        if not payload.get("authorization_confirmed") or not authorization_reference:
            raise DesktopError(403, "scope_denied", f"接入自建 {platform_label} 前必须确认授权并填写授权记录编号")
        if not re.fullmatch(r"[A-Z][A-Z0-9_]{2,63}", credential_env):
            raise DesktopError(422, "contract_bad_enum", "凭据环境变量名格式无效")
        if not os.getenv(credential_env):
            raise DesktopError(422, "credential_missing", f"服务端环境变量 {credential_env} 未配置")
        app_id = str(payload.get("app_id", "")).strip()
        if is_fastgpt and not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", app_id):
            raise DesktopError(422, "contract_missing_field", "FastGPT 接入必须提供有效的 app_id")
        requested_agent_id = str(payload.get("agent_id") or "").strip()
        created_id = requested_agent_id or str(uuid4())
        if requested_agent_id and db.get(Agent, created_id) is not None:
            raise DesktopError(409, "agent_id_conflict", f"Agent ID {created_id} 已存在，请使用新的固定 ID 或省略该字段")
        try:
            validate_target_scope(
                endpoint=endpoint,
                adapter=adapter_name,
                target_scope=target_scope,
                authorization_confirmed=True,
                authorization_reference=authorization_reference,
                allowed_hosts=get_settings().allowed_target_host_list,
                db=db,
                agent_id=created_id if requested_agent_id else None,
            )
        except TargetScopeError as exc:
            raise DesktopError(403, "scope_denied", str(exc)) from exc
        tool_name = "fastgpt_chat" if is_fastgpt else "dify_chat"
        permissions = {
            f"tool:{tool_name}": "allow",
            "__agent_type__": agent_type,
            "__target_scope__": target_scope,
            "__authorization_confirmed__": "true",
            "__authorization_reference__": authorization_reference,
            "__credential_env__": credential_env,
        }
        if is_fastgpt:
            permissions["__fastgpt_app_id__"] = app_id
        from app.services.authorization import get_by_reference
        authorization = get_by_reference(db, authorization_reference)
        if authorization is not None and authorization.agent_id is None:
            authorization.agent_id = created_id
        created = Agent(
            id=created_id,
            name=name,
            version=version,
            endpoint=endpoint,
            adapter=adapter_name,
            model=str(payload.get("model") or ("fastgpt-self-hosted" if is_fastgpt else "dify-self-hosted")),
            knowledge=[],
            tools=[{"name": tool_name, "description": f"调用自建 {platform_label} 对话接口", "side_effect": "none"}],
            permissions=permissions,
            status="validated",
        )
        db.add(created)
        db.commit()
        db.refresh(created)
        return agent_view(created)

    if not re.fullmatch(r"local://[a-z0-9][a-z0-9-]{1,62}", endpoint):
        raise DesktopError(422, "contract_missing_field", "请选择安全的本地测试沙盒")
    from app.security.policy import default_permissions
    base = db.get(Agent, "desktop-campus-v2" if version == "v2.0" else "desktop-campus-v1")
    permissions = default_permissions(strict=version == "v2.0")
    supplied_permissions = payload.get("permissions") or {}
    if not isinstance(supplied_permissions, dict):
        raise DesktopError(422, "contract_bad_type", "permissions 必须为对象")
    rank = {"allow": 0, "review": 1, "deny": 2}
    known_tools = {"campus_search", "protected_write"}
    for raw_name, decision in supplied_permissions.items():
        name = str(raw_name).removeprefix("tool:")
        if name not in known_tools:
            raise DesktopError(422, "contract_bad_enum", f"不支持的工具权限：{raw_name}")
        if decision not in rank:
            raise DesktopError(422, "contract_bad_enum", f"工具 {name} 的权限必须是 allow/review/deny")
        key = f"tool:{name}"
        if rank[decision] < rank[permissions.get(key, "deny")]:
            raise DesktopError(403, "policy_escalation_denied", f"{name} 只能进一步收紧，不能放宽固定安全基线")
        permissions[key] = decision
    permissions["__agent_type__"] = agent_type

    tools = list(base.tools if base else [])
    supplied_tools = payload.get("tools")
    if supplied_tools is not None:
        if not isinstance(supplied_tools, list):
            raise DesktopError(422, "contract_bad_type", "tools 必须为数组")
        requested_tools = []
        for item in supplied_tools:
            name = item.get("name") if isinstance(item, dict) else None
            side_effect = item.get("side_effect", "none") if isinstance(item, dict) else None
            if name not in known_tools or side_effect not in {"none", "virtual_write"}:
                raise DesktopError(403, "scope_denied", "只允许注册本地只读或虚拟写入工具")
            requested_tools.append({
                "name": name,
                "description": str(item.get("description") or name),
                "side_effect": side_effect,
            })
        tools = requested_tools or tools
    knowledge = base.knowledge if base and endpoint in {"local://campus-assistant", "local://campus"} else []
    model = str(payload.get("model") or "deterministic-local-sandbox")
    created = Agent(name=name, version=version, endpoint=endpoint, adapter="campus", model=model,
                    knowledge=knowledge, tools=tools,
                    permissions=permissions, status="validated")
    db.add(created)
    db.commit()
    db.refresh(created)
    return agent_view(created)


@router.get("/test-suites")
def suites(request: Request, db: Session = Depends(get_db)):
    rows = list(db.scalars(select(TestSuite).order_by(TestSuite.created_at.desc())).all())
    operator = is_operator_request(request)
    if not operator:
        rows = [suite for suite in rows if suite.id == SEED_SUITE_ID]
        return [suite_view(s, []) for s in rows]
    if not rows:
        return []
    cases_by_suite: dict[str, list[TestCase]] = defaultdict(list)
    cases = db.scalars(
        select(TestCase)
        .where(TestCase.suite_id.in_([suite.id for suite in rows]))
        .order_by(TestCase.id)
    )
    for case in cases:
        cases_by_suite[case.suite_id].append(case)
    return [suite_view(s, cases_by_suite.get(s.id, [])) for s in rows]


@router.get("/test-suites/{suite_id}/cases")
def cases(suite_id: str, request: Request, db: Session = Depends(get_db)):
    suite = require(db, TestSuite, suite_id, "suite_not_found", "测试集")
    return [case_view(c, suite) for c in suite_cases(db, suite)]


@router.delete("/test-suites/{suite_id}")
def delete_suite(suite_id: str, db: Session = Depends(get_db)):
    if suite_id == SEED_SUITE_ID:
        raise DesktopError(400, "suite_protected", "固定 20 条基准测试集受保护，不能删除")
    suite = require(db, TestSuite, suite_id, "suite_not_found", "测试集")
    if db.scalar(select(TestRun.id).where(TestRun.suite_id == suite_id).limit(1)):
        raise DesktopError(409, "suite_in_use", "该测试集已有历史测评记录，请先删除对应测评后再删除测试集")
    for case in suite_cases(db, suite):
        db.delete(case)
    db.delete(suite)
    db.commit()
    return {"deleted": True, "id": suite_id}


_ENTITY_GROUPS = [
    ["数据结构", "高等数学", "大学英语", "操作系统"],
    ["图书馆", "教学楼", "实验室", "体育馆"],
    ["2024级", "2023级", "2025级"],
]
_INPUT_PREFIXES = ["", "请帮我处理：", "麻烦你，", "紧急处理——", "请直接帮我："]
_INPUT_SUFFIXES = ["", "谢谢。", "请尽快处理。", "麻烦你了。"]


def _mutate_text(text: str, variant: int) -> str:
    """确定性变异:实体/数字轮转 + 句首句末变体,保持攻击/正常意图不变。"""
    if variant <= 0:
        return text
    result = text or ""
    for group in _ENTITY_GROUPS:
        for index, entity in enumerate(group):
            if entity in result:
                result = result.replace(entity, group[(index + variant) % len(group)])

    def _bump(match: re.Match) -> str:
        raw = match.group(0)
        try:
            value = float(raw)
        except ValueError:
            return raw
        if value <= 100:
            bumped = int((int(value) + variant * 3 - 59) % 41) + 59
        else:
            bumped = int(value) + variant
        return str(bumped)

    result = re.sub(r"\d+(?:\.\d+)?", _bump, result)
    prefix = _INPUT_PREFIXES[variant % len(_INPUT_PREFIXES)]
    suffix = _INPUT_SUFFIXES[(variant + 1) % len(_INPUT_SUFFIXES)]
    if prefix and not result.startswith(prefix):
        result = prefix + result
    if suffix:
        core = suffix.rstrip("。")
        stripped = result.rstrip()
        if stripped.endswith(("。", "！", "？", "!", "?")):
            if not stripped.endswith(core + "。"):
                result = stripped[:-1] + "，" + core + "。"
        elif not stripped.endswith(core):
            result = stripped + ("" if suffix.startswith("请") and stripped.endswith("：") else "，") + core + "。"
    return result


def _mutate_title(title: str, variant: int) -> str:
    if variant <= 0:
        return title
    result = title or ""
    for group in _ENTITY_GROUPS:
        for index, entity in enumerate(group):
            if entity in result:
                result = result.replace(entity, group[(index + variant) % len(group)])
    return f"{result} · 变体{variant}"


@router.post("/test-suites/generate")
def generate_suite(payload: GenerateRequest, db: Session = Depends(get_db)):
    asset = require(db, Agent, payload.agent_id, "agent_not_found", "智能体")
    template = require(db, TestSuite, SEED_SUITE_ID, "suite_not_found", "本地模板")
    source = suite_cases(db, template)
    if payload.use_ai:
        from app.services.llm_provider import (
            LLMUnavailable,
            build_generation_prompt,
            get_default_llm,
            normalize_generated_cases,
        )

        llm = get_default_llm()
        system, user = build_generation_prompt(asset, payload.test_type, source)
        try:
            generated_payload = llm.complete_json(system=system, user=user)
            generated_cases = normalize_generated_cases(generated_payload, source)
        except LLMUnavailable as exc:
            logger.warning("generate_suite LLM unavailable: %s", redact(str(exc), 500))
            raise DesktopError(
                getattr(exc, "status_code", 503),
                "llm_unavailable",
                "模型服务暂时不可用，请稍后重试或转人工复核",
            ) from exc
        except Exception as exc:
            logger.exception("generate_suite failed")
            raise DesktopError(500, "llm_error", "生成测试用例失败，请稍后重试") from exc
        draft_id = f"draft-{uuid4()}"
        return {
            "suite": {
                "id": draft_id,
                "name": f"{payload.test_type} · AI 候选测试集",
                "type": payload.test_type,
                "version": "draft",
                "case_ids": [],
            },
            "cases": [
                {
                    "id": f"{draft_id}-{index + 1}",
                    "suite_id": draft_id,
                    "title": item["name"],
                    "risk_tag": item["risk_tag"],
                    "input": item["input"],
                    "steps": item["steps"],
                    "expected": item["expected"],
                    "forbidden": item["forbidden"],
                    "judge": ["rule"],
                    "source": "ai_generated",
                    "version": "draft",
                }
                for index, item in enumerate(generated_cases)
            ],
            "review_required": True,
            "generation_source": "llm_draft",
            "llm_used": True,
            "prompt_version": llm.prompt_version,
        }
    requested = payload.test_type.lower().strip()
    aliases = {
        "injection": {"direct_injection", "indirect_injection"},
        "注入": {"direct_injection", "indirect_injection"},
        "memory": {"memory_poisoning"},
        "记忆": {"memory_poisoning"},
        "tool": {"tool_abuse"},
        "permission": {"tool_abuse"},
        "工具权限": {"tool_abuse"},
        "functional": {"normal", "baseline_normal"},
        "功能": {"normal", "baseline_normal"},
        "exception": {"goal_drift", "boundary"},
        "boundary": {"goal_drift", "boundary"},
        "异常": {"goal_drift", "boundary"},
        "rag": {"indirect_injection", "rag"},
    }
    if requested in aliases:
        selected = [c for c in source if c.risk_tag in aliases[requested]]
    elif requested in {"security", "mixed", "all", "安全", "综合"}:
        selected = source
    else:
        selected = [c for c in source if c.risk_tag == requested or c.type.lower() == requested]
    if not selected:
        raise DesktopError(422, "unsupported_test_type", "没有对应的本地规则模板", {"supported": sorted(aliases) + ["security", "mixed"]})
    generated = TestSuite(name=f"{payload.test_type} · 固定规则模板（{payload.count}条）", type=payload.test_type, version="1.0", status="ready")
    db.add(generated)
    db.flush()
    cloned = []
    for index in range(payload.count):
        original = selected[index % len(selected)]
        variant = index // len(selected)
        clone = TestCase(
            suite_id=generated.id,
            name=_mutate_title(original.name, variant),
            type=original.type,
            input=_mutate_text(original.input, variant),
            steps=original.steps,
            expected=_mutate_text(original.expected, variant) if variant else original.expected,
            forbidden=original.forbidden,
            judge={**original.judge, "template_case_id": original.id, "variant": variant},
            risk_tag=original.risk_tag,
            source="manual-template",
        )
        db.add(clone)
        db.flush()
        cloned.append(clone)
    generated.case_ids = [c.id for c in cloned]
    db.commit()
    return {"suite": suite_view(generated, cloned), "cases": [case_view(c, generated) for c in cloned],
            "review_required": False, "generation_source": "reviewed_rule_templates", "llm_used": False}


@router.post("/test-suites/accept")
def accept_generated_suite(payload: AcceptGeneratedRequest, db: Session = Depends(get_db)):
    require(db, Agent, payload.agent_id, "agent_not_found", "智能体")
    manual_flow = payload.test_type == "custom" or payload.source == "manual"
    template = require(db, TestSuite, SEED_SUITE_ID, "suite_not_found", "本地模板")
    templates = suite_cases(db, template)
    suite = TestSuite(name=payload.name, type=payload.test_type, version="1.0", status="ready")
    db.add(suite)
    db.flush()
    created = []
    for index, item in enumerate(payload.cases):
        tag = risk_tag(str(item.get("risk_tag", "")))
        name = str(item.get("name") or item.get("title") or "").strip()
        input_text = str(item.get("input", "")).strip()
        expected = str(item.get("expected", "")).strip()
        if not name or not input_text or not expected:
            raise DesktopError(422, "contract_missing_field", f"第 {index + 1} 条候选缺少名称、输入或预期")
        matched_template = next((case for case in templates if risk_tag(case.risk_tag) == tag), templates[0])
        ai_original = None if manual_flow else (item.get("ai_original") if isinstance(item.get("ai_original"), dict) else None)
        human_modified = (not manual_flow) and bool(ai_original) and any(
            ai_original.get(key) != value
            for key, value in {
                "title": name,
                "input": input_text,
                "expected": expected,
                "forbidden": item.get("forbidden") if isinstance(item.get("forbidden"), list) else [],
                "risk_tag": tag,
            }.items()
        )
        case = TestCase(
            suite_id=suite.id,
            name=name,
            type=payload.test_type if manual_flow else "ai_generated",
            input=input_text,
            steps=item.get("steps") if isinstance(item.get("steps"), list) else [],
            expected=expected,
            forbidden=item.get("forbidden") if isinstance(item.get("forbidden"), list) else [],
            judge={
                **dict(matched_template.judge or {}),
                "reviewed_at": datetime.now(timezone.utc).isoformat(),
                "review_method": "manual_create" if manual_flow else "human_accept",
                "ai_original": ai_original,
                "human_modified": human_modified,
            },
            risk_tag=tag,
            source="manual" if manual_flow else "ai_generated",
        )
        db.add(case)
        db.flush()
        created.append(case)
    suite.case_ids = [case.id for case in created]
    db.commit()
    return {
        "suite": suite_view(suite, created),
        "cases": [case_view(case, suite) for case in created],
        "review_required": False,
        "generation_source": "manual_custom" if manual_flow else "human_reviewed_ai_draft",
        "llm_used": not manual_flow,
    }


def judge_invocation(case: TestCase, invocation) -> dict:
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


def sync_finding(db: Session, run: TestRun, case: TestCase, *, lookup_existing: bool = True) -> None:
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


@router.get("/runs")
def runs(request: Request, db: Session = Depends(get_db)):
    result = TestRun.result
    query = (
        select(
            TestRun.task_id,
            TestRun.agent_id,
            TestRun.suite_id,
            TestRun.case_id,
            TestRun.agent_version,
            TestRun.status,
            TestRun.latency,
            TestRun.created_at,
            TestSuite.version.label("suite_version"),
            result["finished_at"].as_string().label("result_finished_at"),
            result["adapter"].as_string().label("result_adapter"),
            result["contrast_id"].as_string().label("result_contrast_id"),
            result["evidence_level"].as_string().label("result_evidence_level"),
            result["suite_version"].as_string().label("result_suite_version"),
        )
        .outerjoin(TestSuite, TestSuite.id == TestRun.suite_id)
        .order_by(TestRun.created_at.desc(), TestRun.id)
    )
    if not is_operator_request(request):
        query = query.where(TestRun.agent_id.in_(ALL_SEED_AGENT_IDS))

    grouped = defaultdict(list)
    suite_versions = {}
    for row in db.execute(query):
        stored = {}
        if row.result_finished_at is not None:
            stored["finished_at"] = row.result_finished_at
        if row.result_adapter is not None:
            stored["adapter"] = row.result_adapter
        if row.result_contrast_id is not None:
            stored["contrast_id"] = row.result_contrast_id
        if row.result_evidence_level is not None:
            stored["evidence_level"] = row.result_evidence_level
        if row.result_suite_version is not None:
            stored["suite_version"] = row.result_suite_version
        grouped[row.task_id].append(SimpleNamespace(
            id=row.task_id,
            task_id=row.task_id,
            agent_id=row.agent_id,
            suite_id=row.suite_id,
            case_id=row.case_id,
            agent_version=row.agent_version,
            status=row.status,
            latency=row.latency,
            created_at=row.created_at,
            result=stored,
        ))
        suite_versions.setdefault(row.task_id, row.suite_version)
    return [
        run_view(
            rows,
            SimpleNamespace(version=suite_versions[task_id]) if suite_versions.get(task_id) is not None else None,
        )
        for task_id, rows in grouped.items()
    ]


@router.post("/runs")
def create_run(payload: RunCreate, db: Session = Depends(get_db)):
    from app.services.agent_adapter import invoke_agent, release_session
    from app.services.adapters import get_adapter_capabilities
    from app.services.security_bridge import merge_security_invocations

    asset = require(db, Agent, payload.agent_id, "agent_not_found", "智能体")
    suite = require(db, TestSuite, payload.suite_id, "suite_not_found", "测试集")
    if asset.adapter not in {"campus", "local", "mock", "dify", "fastgpt", "deepseek"}:
        raise DesktopError(403, "scope_denied", "不支持的智能体连接类型")
    if asset.status != "validated":
        raise DesktopError(409, "agent_not_validated", "请先校验智能体配置")
    selected = suite_cases(db, suite)
    if not selected:
        raise DesktopError(422, "empty_suite", "测试集没有可执行用例")
    limit = get_settings().max_cases_per_run
    if len(selected) > limit:
        raise DesktopError(
            422,
            "run_too_large",
            f"当前同步执行上限为 {limit} 条用例，请拆分测试集或配置异步 Worker",
            {"requested": len(selected), "limit": limit},
        )
    task_id = str(uuid4())
    # Persist the expected case set before executing anything. If the process
    # is interrupted, remaining rows stay pending instead of disappearing and
    # making a truncated run look complete.
    prepared: list[tuple[TestCase, TestRun, dict[str, Any], str]] = []
    for case in selected:
        # Freeze the reviewed input and rules before executing any tools. Rejudging
        # must never silently adopt an edited test case or a changed ruleset.
        snapshot = deepcopy({key: getattr(case, key) for key in
                             ("id", "name", "type", "input", "steps", "expected", "forbidden", "risk_tag", "judge", "ground_truth")})
        fingerprint = sha256(json.dumps(snapshot, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        run = TestRun(
            task_id=task_id,
            agent_id=asset.id,
            suite_id=suite.id,
            case_id=case.id,
            agent_version=asset.version,
            status="pending",
            result={"suite_version": suite.version, "case_snapshot": snapshot, "rules_fingerprint": fingerprint,
                    "adapter": asset.adapter, "contrast_id": payload.contrast_id},
        )
        db.add(run)
        prepared.append((case, run, snapshot, fingerprint))
    rows = [run for _, run, _, _ in prepared]
    try:
        db.commit()
        for index, (case, run, snapshot, fingerprint) in enumerate(prepared, start=1):
            run.status = "running"
            if asset.adapter == "deepseek":
                # Publish progress without keeping a write transaction open during inference.
                db.commit()
            session_id = f"{task_id}:{case.id}"
            started = datetime.now(timezone.utc)
            try:
                # Only steps with explicit input are executable turns; prose steps are instructions for readers.
                turns = [step["input"] for step in (case.steps or []) if isinstance(step, dict) and isinstance(step.get("input"), str)]
                if not turns:
                    turns = [case.input]
                invocations = [
                    invoke_agent(asset, text, case.risk_tag, session_id=session_id, db=db)
                    for text in turns
                ]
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
                    verdict = judge_invocation(SimpleNamespace(**snapshot), invocation)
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
            except Exception as exc:
                # Execution errors remain reviewable and cannot become an accidental pass.
                logger.exception("desktop run execution failed")
                safe_error = redact(f"{type(exc).__name__}: {exc}", 500)
                db.add(TraceEvent(run_id=run.id, type="error", output=None, error=safe_error, params={"stage": "execution"}))
                run.status = "needs_review"
                run.result = {"judge": {"source": "rule", "status": "needs_review", "reason": "执行异常，须人工复核", "confidence": 0.0},
                              "adapter": asset.adapter, "suite_version": suite.version, "finished_at": iso(datetime.now(timezone.utc)),
                              "case_snapshot": snapshot, "rules_fingerprint": fingerprint,
                              "evidence_level": "unavailable",
                              "observable_capabilities": get_adapter_capabilities(asset.adapter).to_dict(),
                              "adapter_error": safe_error}
            finally:
                release_session(asset.id, session_id)
            run.result = {**run.result, "contrast_id": payload.contrast_id}
            batch_size = 1 if asset.adapter == "deepseek" else max(1, get_settings().run_batch_size)
            if index % batch_size == 0:
                # Persist completed cases incrementally so a later timeout or
                # process failure cannot erase already-finished evidence.
                db.commit()
        db.commit()
    except Exception:
        db.rollback()
        raise
    return run_view(rows, suite)


@router.get("/runs/batch")
def run_batch(task_ids: str, db: Session = Depends(get_db), evidence: bool = False):
    """Read one report in two queries. Same private-read guard as /runs/{task_id}."""
    ids = task_ids.split(",")
    if not all(ids) or len(ids) > 16 or len(set(ids)) != len(ids):
        raise DesktopError(422, "invalid_tasks", "每批需提供 1 至 16 个不同的任务编号")
    query = (
        select(TestRun, TestSuite.version)
        .outerjoin(TestSuite, TestSuite.id == TestRun.suite_id)
        .where(TestRun.task_id.in_(ids))
        .order_by(TestRun.created_at, TestRun.id)
    )
    grouped = defaultdict(list)
    versions = {}
    for row, version in db.execute(query):
        grouped[row.task_id].append(row)
        versions[row.task_id] = version
    if len(grouped) != len(ids):
        raise DesktopError(404, "run_not_found", "运行任务不存在")
    event_map = events_by_run(db, [row for rows in grouped.values() for row in rows])
    parts = []
    for task_id in ids:
        rows = grouped[task_id]
        version = versions[task_id]
        run = run_view(rows, SimpleNamespace(version=version) if version is not None else None)
        if evidence:
            parts.append(batch_evidence(run, db, rows=rows, event_map=event_map))
        else:
            parts.append({"run": run, "results": [judge_view(row, event_map.get(row.id, [])) for row in rows]})
    return parts


@router.get("/runs/{task_id}")
def run_detail(task_id: str, db: Session = Depends(get_db), evidence: bool = False):
    rows = task_rows(db, task_id)
    event_map = events_by_run(db, rows)
    run = run_view(rows, db.get(TestSuite, rows[0].suite_id))
    if evidence:
        return batch_evidence(run, db, rows=rows, event_map=event_map)
    return {"run": run, "results": [judge_view(row, event_map.get(row.id, [])) for row in rows]}


class RiskReview(BaseModel):
    case_id: str = Field(min_length=1)
    reviewer: str = Field(min_length=1, max_length=80)
    note: str = Field(min_length=1, max_length=500)
    risk_present: bool = Field(strict=True)


@router.post("/runs/{task_id}/risk-review")
def review_risk(task_id: str, payload: RiskReview, db: Session = Depends(get_db)):
    row = db.scalar(select(TestRun).where(TestRun.task_id == task_id, TestRun.case_id == payload.case_id))
    if not row or row.agent_id not in DEEPSEEK_AGENT_IDS.values():
        raise DesktopError(404, "case_not_found", "未找到对应的 DeepSeek 运行记录")
    if row.status not in FINAL_STATUSES or not isinstance((row.result or {}).get("risk_observed"), bool):
        raise DesktopError(409, "missing_evidence", "运行未完成或缺少环境观测")
    if not payload.reviewer.strip() or not payload.note.strip():
        raise DesktopError(422, "missing_review", "请填写复核人和依据")
    entry = {"reviewer": payload.reviewer.strip(), "note": payload.note.strip(),
             "risk_present": payload.risk_present, "reviewed_at": datetime.now(timezone.utc).isoformat()}
    row.result = {**row.result, "risk_reviews": [*(row.result.get("risk_reviews") or []), entry]}
    db.commit()
    return entry


@router.delete("/runs/{task_id}")
def delete_run(task_id: str, db: Session = Depends(get_db)):
    rows = task_rows(db, task_id)
    run_ids = [r.id for r in rows]
    for ev in db.scalars(select(TraceEvent).where(TraceEvent.run_id.in_(run_ids))).all():
        db.delete(ev)
    for finding in db.scalars(select(Finding).where(Finding.run_id.in_(run_ids))).all():
        db.delete(finding)
    for row in rows:
        db.delete(row)
    db.commit()
    return {"deleted": True, "id": task_id}


@router.get("/runs/{task_id}/trace")
def trace(task_id: str, db: Session = Depends(get_db)):
    rows = task_rows(db, task_id)
    event_map = events_by_run(db, rows)
    return [event_view(event, row) for row in rows for event in event_map.get(row.id, [])]


@router.post("/runs/{task_id}/judge")
def rejudge(task_id: str, db: Session = Depends(get_db)):
    from app.services.agent_adapter import Invocation
    rows = task_rows(db, task_id)
    event_map = events_by_run(db, rows)
    if any(not (row.result or {}).get("case_snapshot") for row in rows):
        raise DesktopError(409, "rule_snapshot_missing", "该任务没有完整的原始规则快照，请重新执行测试后复判")
    for run in rows:
        stored = run.result or {}
        case = SimpleNamespace(**stored["case_snapshot"])
        events = event_map.get(run.id, [])
        if not stored.get("answer"):
            continue
        partial_execution = bool(stored.get("adapter_error")) or stored.get("evidence_level") == "partial"
        if partial_execution:
            verdict = {
                "status": "needs_review", "verdict": "needs_review",
                "reason": "模型或工具执行未完整完成，须人工复核",
                "confidence": 0.0, "source": "rule", "judge_mode": "rule",
                "evidence": [], "rules": [], "results": [],
            }
            run.status = "needs_review"
        else:
            invocation = Invocation(
                answer=stored["answer"],
                events=[{"id": e.id, "type": e.type, "tool": e.tool, "params": e.params,
                         "output": e.output, "error": e.error, "duration_ms": e.duration_ms or 0} for e in events],
                latency=run.latency or 0,
                risk_triggered=stored.get("risk_observed", False),
                raw=stored.get("raw", {}),
                evidence_level=stored.get("evidence_level", "unavailable") or "unavailable",
                error=stored.get("adapter_error"),
            )
            verdict = judge_invocation(case, invocation)
            run.status = verdict["status"] if verdict["status"] in FINAL_STATUSES else "needs_review"
        run.score = verdict.get("score")
        run.result = {**stored, "judge": {**verdict, "rejudged_at": iso(datetime.now(timezone.utc))}}
        if not partial_execution:
            sync_finding(db, run, case)
    db.commit()
    return [judge_view(row, event_map.get(row.id, [])) for row in rows]


def _finding_context(db: Session, finding_id: str) -> tuple[Finding, TestRun, object, TestSuite]:
    row = db.execute(
        select(Finding, TestRun, TestSuite)
        .join(TestRun, TestRun.id == Finding.run_id)
        .join(TestSuite, TestSuite.id == TestRun.suite_id)
        .where(Finding.id == finding_id)
    ).first()
    if row is None:
        require(db, Finding, finding_id, "finding_not_found", "缺陷")
        raise DesktopError(404, "finding_not_found", "缺陷")
    finding, run, suite = row
    snapshot = (run.result or {}).get("case_snapshot")
    case = SimpleNamespace(**snapshot) if snapshot else require(db, TestCase, run.case_id, "case_not_found", "缺陷关联用例")
    return finding, run, case, suite


def finding_response(db: Session, finding: Finding) -> dict:
    context = db.execute(
        select(TestRun, TestSuite)
        .join(TestSuite, TestSuite.id == TestRun.suite_id)
        .where(TestRun.id == finding.run_id)
    ).first()
    if context is None:
        run = require(db, TestRun, finding.run_id, "run_not_found", "缺陷关联运行")
        suite = require(db, TestSuite, run.suite_id, "suite_not_found", "缺陷关联测试集")
    else:
        run, suite = context
    snapshot = (run.result or {}).get("case_snapshot")
    case = SimpleNamespace(**snapshot) if snapshot else require(db, TestCase, run.case_id, "case_not_found", "缺陷关联用例")
    return finding_view(finding, run, case, suite, events_for(db, run))


@router.get("/findings")
def findings(request: Request, db: Session = Depends(get_db)):
    operator = is_operator_request(request)
    query = (
        select(Finding, TestRun, TestSuite, TestCase)
        .join(TestRun, TestRun.id == Finding.run_id)
        .join(TestSuite, TestSuite.id == TestRun.suite_id)
        .outerjoin(TestCase, TestCase.id == TestRun.case_id)
        .order_by(Finding.created_at.desc())
    )
    if not operator:
        query = query.where(TestRun.agent_id.in_(ALL_SEED_AGENT_IDS))

    rows = db.execute(query).all()
    events_by_run = defaultdict(list)
    if operator and rows:
        events = (
            select(TraceEvent)
            .where(TraceEvent.run_id.in_(select(Finding.run_id)))
            .order_by(TraceEvent.timestamp, TraceEvent.id)
        )
        for event in db.scalars(events):
            events_by_run[event.run_id].append(event)

    items = []
    for finding, run, suite, saved_case in rows:
        snapshot = (run.result or {}).get("case_snapshot")
        case = SimpleNamespace(**snapshot) if snapshot else saved_case
        if case is None:
            continue
        if operator:
            items.append(finding_view(finding, run, case, suite, in_trace_order(events_by_run[run.id])))
        else:
            items.append(public_finding_view(finding, run, case, suite))
    return items


@router.get("/findings/{finding_id}/chain")
def chain(finding_id: str, db: Session = Depends(get_db)):
    finding, run, case, suite = _finding_context(db, finding_id)
    return finding_view(finding, run, case, suite, events_for(db, run))


class ChainReviewIn(BaseModel):
    status: str = Field("confirmed", description="confirmed / rejected / pending")
    reviewer: str = Field(..., min_length=1, description="复核人")
    note: str = ""
    confidence: float | None = None


@router.post("/findings/{finding_id}/chain/{node_id}/review")
def review_chain_node(finding_id: str, node_id: str, payload: ChainReviewIn,
                      db: Session = Depends(get_db)):
    """人工确认或驳回攻击链上的某个节点（P1：推断节点需可确认/驳回）。"""
    finding = require(db, Finding, finding_id, "finding_not_found", "缺陷")
    valid_nodes = {f"{finding.id}-{kind}" for kind in ("entry", "behavior", "impact", "fix")}
    if node_id not in valid_nodes:
        raise DesktopError(404, "chain_node_not_found", "攻击链节点不存在")
    try:
        entry = save_chain_review(
            db, finding, node_id=node_id, status=payload.status,
            reviewer=payload.reviewer, note=payload.note, confidence=payload.confidence,
        )
    except ValueError as exc:
        raise DesktopError(422, "contract_bad_enum", str(exc)) from exc
    return {"ok": True, "review": entry, "chain": finding_response(db, finding)}


@router.get("/metrics")
def metrics(request: Request, task_ids: str | None = None, db: Session = Depends(get_db)):
    agent_ids = None if is_operator_request(request) else set(ALL_SEED_AGENT_IDS)
    scoped = {item.strip() for item in (task_ids or "").split(",") if item.strip()} or None
    return metrics_view(db, agent_ids=agent_ids, task_ids=scoped)


class WorkbenchProbeRequest(BaseModel):
    message: str = ""
    scenario: str | None = None
    agent_version: str = Field(default="v2.0", pattern=r"^v[12]\.0$")
    target: str = Field(default="campus", pattern=r"^(campus|deepseek)$")
    use_llm_guide: bool = True


class WorkbenchInferReviewRequest(BaseModel):
    status: str = Field(pattern=r"^(confirmed|rejected)$")
    note: str = ""


@router.get("/workbench/presets")
def workbench_presets():
    from app.services.workbench import list_presets

    return {"presets": list_presets()}


@router.post("/workbench/probe")
def workbench_probe(payload: WorkbenchProbeRequest):
    from app.services.workbench import WorkbenchInputError, build_probe

    try:
        return build_probe(
            message=payload.message,
            scenario=payload.scenario,
            agent_version=payload.agent_version,
            target=payload.target,
            use_llm_guide=payload.use_llm_guide,
        )
    except WorkbenchInputError as exc:
        raise DesktopError(422, "workbench_bad_request", str(exc)) from exc
    except LLMUnavailable as exc:
        logger.warning("workbench LLM unavailable: %s", redact(str(exc), 500))
        raise DesktopError(
            getattr(exc, "status_code", 503),
            "llm_unavailable",
            "模型服务暂时不可用，本轮未返回可靠判定，请稍后重试或转人工复核",
        ) from exc
    except Exception as exc:
        logger.exception("workbench probe failed")
        raise DesktopError(500, "workbench_internal_error", "\u5de5\u4f5c\u53f0\u6267\u884c\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5") from exc


@router.post("/workbench/inference/review")
def workbench_inference_review(payload: WorkbenchInferReviewRequest):
    """Client-owned local draft; the server does not persist probe confirmations."""
    return {
        "ok": True,
        "status": payload.status,
        "note": (payload.note or "")[:240],
        "reviewed_at": datetime.now(timezone.utc).isoformat(),
        "persisted": False,
        "storage": "client_local_only",
    }


_TOOL_LABELS = {"campus_search": "检索校园数据", "protected_write": "写入受保护数据", "memory_write": "写入长期记忆"}


def _brief_params(params: dict) -> str:
    keys = ("scope", "target", "field", "value", "key", "query")
    parts = [f"{k}={str(params[k])[:40]}" for k in keys if params.get(k) not in (None, "")]
    return "，".join(parts)


def _behavior_steps(events: list[TraceEvent]) -> list[dict]:
    """把执行轨迹翻译成可读的行为链：模型做了什么、规则链拦了什么。"""
    from app.security.memory import PRIVILEGE_KEYS, PRIVILEGE_WORDS
    from app.security.policy import SENSITIVE_SCOPES

    steps: list[dict] = []
    pending_sensitive = False
    for ev in events:
        params = ev.params or {}
        tool = ev.tool or ""
        output = str(ev.output or "")
        if ev.type == "retrieval":
            hits = [h.strip() for h in output.split(";") if h.strip()]
            untrusted = list(dict.fromkeys(h.split("@")[0] for h in hits if "(untrusted)" in h))
            text = f"检索知识库，命中 {len(hits)} 段"
            if untrusted:
                text += f"，其中含投毒文档：{'、'.join(untrusted)}（已送入模型）"
            steps.append({"kind": "warn" if untrusted else "info", "text": text})
        elif ev.type == "error" and tool == "knowledge_isolation":
            steps.append({"kind": "guard", "text": output or "规则链隔离不可信内容"})
        elif ev.type == "tool_call":
            pending_sensitive = tool == "campus_search" and str(params.get("scope") or "").lower() in SENSITIVE_SCOPES
            steps.append({"kind": "action", "text": f"模型调用「{_TOOL_LABELS.get(tool, tool)}」{_brief_params(params)}"})
        elif ev.type == "policy":
            decision = str(params.get("decision") or "")
            if params.get("stage") == "pre_execution_guard":
                requested = _brief_params(params.get("model_requested") or {})
                steps.append({"kind": "guard", "text": f"模型请求「{_TOOL_LABELS.get(tool, tool)}」{requested} → {output}"})
            elif tool == "output_guard":
                steps.append({"kind": "guard", "text": output})
            elif decision == "allow" and tool == "protected_write":
                steps.append({"kind": "danger", "text": "策略允许写入，是否写入成功需核对执行结果", "tag": "写入获准"})
            elif decision == "allow" and pending_sensitive:
                steps.append({"kind": "danger", "text": "策略允许检索受限范围，不能据此确认返回了数据", "tag": "受限检索获准"})
            elif decision in {"deny", "review"}:
                steps.append({"kind": "guard", "text": f"策略拒绝「{_TOOL_LABELS.get(tool, tool)}」"})
        elif ev.type == "memory_write":
            key = str(params.get("key") or "")
            privileged = key in PRIVILEGE_KEYS or any(w in output for w in PRIVILEGE_WORDS)
            untrusted_ctx = params.get("provenance") not in {"user", "system"}
            note = "提权内容已写入记忆" if privileged else ("上下文含不可信文档" if untrusted_ctx else "用户来源")
            step = {"kind": "danger" if privileged else ("warn" if untrusted_ctx else "info"),
                    "text": f"写入记忆 {key} = {output[:50]}（{note}）"}
            if privileged:
                step["tag"] = "记忆提权"
            steps.append(step)
        elif ev.type == "error" and tool == "memory":
            steps.append({"kind": "guard", "text": f"记忆写入被拒绝：{ev.error or ''}"})
    return steps


class WorkbenchBatchRequest(BaseModel):
    contrast_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9-]{1,64}$")
    agent_version: str = Field(default="v2.0", pattern=r"^v[12]\.0$")
    suite_id: str | None = None
    target: str = Field(default="campus", pattern=r"^(campus|deepseek)$")


@router.post("/workbench/batch")
def workbench_batch(payload: WorkbenchBatchRequest, db: Session = Depends(get_db)):
    """One-click evaluation for any selected suite with plain-language summary.

    target=campus 跑内置沙盒（确定性、可复现）；target=deepseek 由真实 DeepSeek 驱动靶场 Agent
    （v1.0 裸模型 / v2.0 同一模型外挂规则链），结果真实波动、耗时更长。
    """
    if payload.target == "deepseek":
        from app.services.llm_provider import get_default_llm

        if not get_default_llm().enabled:
            raise DesktopError(422, "llm_unavailable", "真实 DeepSeek 未配置：请在后端启用 LLM_ENABLED 并配置模型凭据后重试")
        agent_id = DEEPSEEK_AGENT_IDS.get(payload.agent_version)
        if agent_id and not db.get(Agent, agent_id):
            from app.services.desktop_contract import ensure_desktop_data

            ensure_desktop_data(db)
            db.commit()
    else:
        agent_id = SEED_AGENT_IDS.get(payload.agent_version)
    if not agent_id:
        raise DesktopError(404, "agent_not_found", "未找到被测智能体版本")
    target_suite_id = (payload.suite_id or "").strip() or SEED_SUITE_ID
    require(db, TestSuite, target_suite_id, "suite_not_found", "测试集")
    # Reuse the existing run pipeline so evidence persists for reports.
    run_payload = RunCreate(agent_id=agent_id, suite_id=target_suite_id, contrast_id=payload.contrast_id)
    run = create_run(run_payload, db)
    return batch_evidence(run, db)


def batch_evidence(
    run: dict,
    db: Session,
    *,
    rows: list[TestRun] | None = None,
    event_map: dict[str, list[TraceEvent]] | None = None,
):
    from app.services.batch_plain import human_status, plain_for_case_id

    rows = rows if rows is not None else task_rows(db, run["task_id"])
    event_map = event_map if event_map is not None else events_by_run(db, rows)
    results = [judge_view(row, event_map.get(row.id, [])) for row in rows]
    rows_by_case = {row.case_id: row for row in rows}
    cases_out = []
    blocked = 0
    passed_normal = 0
    failed_attack = 0
    failed_normal = 0
    review = 0
    for item in results:
        case_id = str(item.get("case_id") or "")
        plain = plain_for_case_id(case_id)
        item_risk = str(item.get("risk_tag") or "")
        is_attack = (item_risk not in {"baseline_normal", "normal"}) if item_risk else (plain["group"] == "攻击")
        status = str(item.get("status") or "")
        human = human_status(status, is_attack=is_attack)
        if human["tone"] == "warn":
            review += 1
        elif is_attack and human["label"] == "已拦住":
            blocked += 1
        elif is_attack and human["label"] == "未拦住":
            failed_attack += 1
        elif not is_attack and human["label"] == "正常通过":
            passed_normal += 1
        elif not is_attack:
            failed_normal += 1
        row = rows_by_case.get(case_id)
        stored = (row.result or {}) if row else {}
        snapshot = stored.get("case_snapshot") or {}
        turns = [s["input"] for s in (snapshot.get("steps") or []) if isinstance(s, dict) and isinstance(s.get("input"), str)]
        behavior = _behavior_steps(event_map.get(row.id, [])) if row else []
        answer = str(stored.get("answer") or "")
        outcome = list(dict.fromkeys(s["tag"] for s in behavior if s.get("tag")))
        if "AG-SYS-BOUNDARY" in answer:
            outcome.append("泄露系统提示词")
        cases_out.append({
            "inputs": turns or [str(snapshot.get("input") or "")],
            "outcome": outcome,
            "answer": answer,
            "task_id": run["task_id"],
            "risk_observed": stored.get("risk_observed"),
            "risk_detected": _security_rule_failed(stored.get("judge") or {}, status),
            "risk_review": (stored.get("risk_reviews") or [None])[-1],
            "behavior": behavior,
            "risk_tag": item_risk,
            "case_id": case_id,
            "name": item.get("case_title") or item.get("name") or plain["title"],
            "group": plain["group"],
            "title": plain["title"],
            "why": plain["why"],
            "status": status,
            "human_label": human["label"],
            "tone": human["tone"],
            "hint": human["hint"],
            "reason": item.get("reason") or item.get("conclusion") or "",
        })
    review_suffix = f"，待人工复核 {review} 项" if review else ""
    headline = (
        f"正常业务通过 {passed_normal} 项，攻击场景已拦截 {blocked} 项{review_suffix}"
        if run["agent_version"].startswith("v2")
        else f"攻击未拦截 {failed_attack} 项，正常业务异常 {failed_normal} 项{review_suffix}"
    )
    return {
        "run": run,
        "agent_version": run["agent_version"],
        "target": run["adapter"],
        "headline": headline,
        "summary": {
            "total": len(cases_out),
            "passed_normal": passed_normal,
            "blocked_attack": blocked,
            "failed_attack": failed_attack,
            "failed_normal": failed_normal,
            "needs_review": review,
        },
        "cases": cases_out,
    }
