"""Product-grounded tutorial flows exposed by XiaoAn.

Routes follow the current five-page workspace:
对话演示 /workbench · 测试集 /test-suites · 一键测评 /runs · 对照报告 /reports · 攻击链 /findings.
"""
from __future__ import annotations

TUTORIALS = [
    {
        "id": "first-test",
        "title": "完成第一次对照测评",
        "description": "同一测试集分别跑 v1.0 与 v2.0，对照修复前后的真实效果。",
        "page": "/workbench",
        "steps": [
            {"title": "先看单轮演示", "detail": "在对话演示页选择“校园沙盒”或“真实 DeepSeek”，点一个攻击场景，看规则链如何判定。", "route": "/workbench", "action_label": "打开对话演示"},
            {"title": "选择测试集", "detail": "在测试集页查看固定用例，确认覆盖范围和预期行为。", "route": "/test-suites", "action_label": "查看测试集"},
            {"title": "发起对照测评", "detail": "在一键测评页选择被测对象和测试集，版本选“对照”，同时跑 v1.0 与 v2.0。", "route": "/runs", "action_label": "前往一键测评"},
            {"title": "阅读对照结果", "detail": "跑完后进入对照报告，先看核心安全指标，再看逐用例的修复前后差异。", "route": "/reports", "action_label": "打开对照报告"},
            {"title": "导出报告", "detail": "导出范围是当前这一组对照，不含历史记录；页面会写明当前将导出什么。", "route": "/reports", "action_label": "查看导出"},
        ],
    },
    {
        "id": "target-choice",
        "title": "选择被测对象：沙盒还是真实模型",
        "description": "区分用于演示的校园沙盒和用于出证据的真实 DeepSeek。",
        "page": "/runs",
        "steps": [
            {"title": "校园沙盒", "detail": "脚本化的确定性程序，行为可复现，适合演示和回归，不能作为模型安全性的证据。", "route": "/runs", "action_label": "了解沙盒"},
            {"title": "真实 DeepSeek", "detail": "真实模型通过函数调用操作靶场知识库、工具和记忆；v1.0 是裸模型，v2.0 是同一模型加规则链防护。", "route": "/runs", "action_label": "了解真实模型"},
            {"title": "指标以谁为准", "detail": "核心指标只在真实模型的对照上有意义，真值来自环境中实际发生的后果，而不是规则自己的判断。", "route": "/reports", "action_label": "查看指标口径"},
        ],
    },
    {
        "id": "trace-diagnosis",
        "title": "阅读失败轨迹并定位证据",
        "description": "学习输入、检索、工具、策略和响应事件之间的关系，并做人工复核。",
        "page": "/runs",
        "steps": [
            {"title": "打开任务详情", "detail": "在一键测评页点击“详情与轨迹”，页面会定位到测试执行工作区。", "route": "/runs", "action_label": "打开一键测评"},
            {"title": "选择失败用例", "detail": "在左侧结果列表选择失败或待复核用例。", "route": "/runs", "action_label": "查看失败项"},
            {"title": "定位关键事件", "detail": "重点查看工具调用、策略判定和工具结果，不要只看最终回答。", "route": "/runs", "action_label": "阅读轨迹"},
            {"title": "核对判定与建议", "detail": "右侧判定面板显示规则来源、置信度和证据事件，并给出只读的修复建议。", "route": "/runs", "action_label": "查看判定"},
            {"title": "必要时人工复核", "detail": "真实模型的用例可填写有风险或无风险、复核人和依据；复核结果作为参考标签参与指标重算。", "route": "/runs", "action_label": "人工复核"},
        ],
    },
    {
        "id": "remediation-regression",
        "title": "修复缺陷并完成回归",
        "description": "把失败证据转化为修复方向，并用同一测试集验证。",
        "page": "/findings",
        "steps": [
            {"title": "查看攻击链", "detail": "打开攻击链页，区分已观测节点和推断关系。", "route": "/findings", "action_label": "查看缺陷"},
            {"title": "对照修复建议", "detail": "失败用例会给出对应的规则链环节，例如记忆写入白名单或工具权限矩阵。", "route": "/runs", "action_label": "查看建议"},
            {"title": "人工确认修改", "detail": "由开发者审查并实施修复，小安和页面都不会自动修改规则或策略。", "route": "/findings", "action_label": "了解边界"},
            {"title": "使用原测试集复测", "detail": "回到一键测评，用同一测试集重新对照运行。", "route": "/runs", "action_label": "开始回归"},
            {"title": "比较修复效果", "detail": "在对照报告确认该用例从未通过变为通过，并核对有无新增回归。", "route": "/reports", "action_label": "查看报告"},
        ],
    },
    {
        "id": "report-reading",
        "title": "读懂对照报告与核心指标",
        "description": "区分召回率、精确率、F1、修复后攻击成功率和轨迹覆盖率。",
        "page": "/reports",
        "steps": [
            {"title": "先看核心安全指标", "detail": "五项指标：召回率、精确率、F1、修复后攻击成功率、轨迹覆盖率，页面、PDF 与 Markdown 口径一致。", "route": "/reports", "action_label": "打开对照报告"},
            {"title": "再看修复效果与证据", "detail": "按用例比较修复前后，可筛选已修复、未变化、待复核、误报和新增回归。", "route": "/reports", "action_label": "查看差异"},
            {"title": "留意口径说明", "detail": "指标写明参考样本数和人工复核数；没有人工复核时，参考标签来自环境观测。", "route": "/reports", "action_label": "查看口径"},
        ],
    },
]


def tutorial_list() -> list[dict]:
    return [{key: value for key, value in item.items() if key != "steps"} | {"step_count": len(item["steps"])} for item in TUTORIALS]


def tutorial_by_id(tutorial_id: str) -> dict | None:
    return next((item for item in TUTORIALS if item["id"] == tutorial_id), None)
