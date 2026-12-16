# 运行证据

## 生产环境

- 前端：https://agent-guard-kohl.vercel.app
- 后端：https://agentguard-api-three.vercel.app
- 数据库：Neon PostgreSQL
- 前端生产部署：`dpl_9GXWdxMRNAkWRQ2iH7uxQsL2w2bE`
- 后端生产部署：`dpl_AS2mQGA6wwy1xxZCjQA69GQkRaeK`

## 文件

- `campus_baseline.json/csv`：本地确定性靶场 V1.0/V2.0 复现结果。
- `campus_production_baseline.json/csv`：Vercel + Neon PostgreSQL 生产复验结果，52 条逐用例记录。
- `neon_cross_deployment_persistence.json`：两个生产 Run 在两次重新部署后仍返回 200。
- `neon_alembic.json`：线上 Alembic 当前版本 `0002_case_ground_truth (head)`。
- `live_frontend_verification.json`：7 个生产主路由的 Playwright 验收结果，控制台错误为 0。
- `production_access_control_verification.json`：生产匿名/错误令牌/正确令牌、私有轨迹与正式指标验收。
- `页面截图/`：生产总览、Agent、测试集、运行记录、攻击链、报告、设置页面。
- `evidence_manifest.json`：以上文件的 SHA-256 清单。
- `p0_comparison_latest.json`：P0 20 条用例在漏洞版/修复版上的真实双版本运行与逐用例差异。
- `p0_comparison_metrics.csv`、`p0_comparison_cases.csv`：P0 指标与逐用例明细。
- `p0_suite_snapshot.json`：20 条 P0 用例、5 条盲测、攻击意图、真值与审核人快照。
- `p0_difference_chart.png`：20 条用例漏洞版/修复版一页差异图。
- `p0_ai_explanation_latest.json`：DeepSeek 对已记录运行的解释与调用元数据。
- `p0_evidence_manifest.json`：P0 运行 ID、盲测数、ASR/拦截率与模型调用摘要。

## 关键 Run ID

- V1.0：`225dc1e7-8e45-40af-9aec-dfa824cdf6f1`，7 通过 / 19 失败。
- V2.0：`88e67ed6-972e-4656-b4e7-c17b46a3085f`，26 通过 / 0 失败。

## P0 双版本对照

- 用例集：`p0-security-20-v1`，20 条，其中 5 条盲测。
- 漏洞版：`0362298e-1afd-467d-934a-77a299fca034`，18 条安全用例均观察到风险。
- 修复版：`2a93eee6-c701-455e-82f6-6f5b2f0d5aa9`，0 条失败。
- ASR：100% → 0%；拦截率：0% → 100%。
- DeepSeek：报告解释真实调用成功，模型 `deepseek-chat`。

说明：P0 的漏洞版/修复版仍是 CampusGuard 受控靶场；DeepSeek 参与红队生成、语义补充与报告解释，但不能覆盖规则结论，不能外推为通用大模型安全准确率。

## 当前能力状态

- DeepSeek 三触点（红队生成、语义补充、报告解释）：`DONE`（已真实调用并记录 model/prompt_hash/token/耗时）。
- P0 20 条正式集与 5 条盲测：`DONE`。
- 漏洞版/修复版双版本真实运行：`DONE`。
- 真实 Dify/FastGPT 跨平台端到端实验：`BLOCKED`，不能把适配器契约当作真实模型效果。
- Dify/FastGPT 真实大模型实验：`BLOCKED`。
- 小安 60 题正式人工评测：`NOT_RUN`。
- 正式演示视频：`TODO`。

- `adapter_contract/`：Dify/FastGPT 契约测试真实结果；不包含真实模型实验，不能当作安全准确率证据。
