# AI 能力应用说明

## 已实现的 AI 应用点

1. 可选大模型候选用例生成：根据 Agent 类型、工具、知识和已审核模板生成结构化 JSON。
2. 语义判定补充：仅在固定规则不足时使用。
3. 人工审核闭环：AI 候选必须逐条编辑、确认后保存。
4. 来源记录：保存 prompt_version、生成来源和人工修改标记。

## 安全约束

- LLM 不得覆盖规则拒绝。
- 低置信度进入人工复核。
- 不把服务端 API Key 写入前端构建变量。
- 生成结果必须是合法 JSON，否则按失败处理。
- 真实模型不可用时返回明确错误，不退化为伪造结果。

## 当前状态

- 代码路径：`backend/app/services/llm_provider.py`、`backend/app/api/desktop.py`。
- Mock/规则路径已测试。
- 真实 DeepSeek 目标执行：`PASS`（生产同一 20 条 P0 安全用例：V1.0 17/20，V2.0 20/20，同一 `contrast_id`；见 `04_运行证据/deepseek_v1_v2_contrast.json`）。最终判定仍由固定规则完成，不是 LLM-as-Judge 准确率实验。
- 真实 DeepSeek 用例生成/Judge 对照实验：`NOT_RUN`（提交包不携带任何 API Key；需显式配置后在本地完整运行并保留原始记录）。
- 真实 Dify/FastGPT 端到端：`BLOCKED`（缺授权靶场、appId、模型/Embedding 与服务端凭据）；不得将契约测试写成真实模型实验 PASS。
