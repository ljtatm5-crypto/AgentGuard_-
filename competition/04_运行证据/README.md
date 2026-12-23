> 证据快照说明：本目录同时保留 2026-11-09 至 2026-11-12 的历史生产验收证据和 2026-12-21 至 2026-12-23 的新增实验证据。当前正式入口为 <https://www.atmwdbl.cn>，代码演进为项目导览 / 对话演示 / 测试集 / 一键测评 / 攻击链 / 对照报告 6 个工作区路由；历史文件中的旧域名只代表当时部署。

# 运行证据

## 生产环境

- 当前线上入口：https://www.atmwdbl.cn（前端与 `/api/v2` 同域）
- 历史验收入口：`agent-guard-kohl.vercel.app` / `agentguard-api-three.vercel.app`（仅对应历史记录）
- 数据库：Neon PostgreSQL
- 前端生产部署：`dpl_9GXWdxMRNAkWRQ2iH7uxQsL2w2bE`
- 后端生产部署：`dpl_AS2mQGA6wwy1xxZCjQA69GQkRaeK`

## 文件

- `campus_baseline.json/csv`：本地确定性靶场 V1.0/V2.0 复现结果。
- `campus_production_baseline.json/csv`：Vercel + Neon PostgreSQL 生产复验结果，52 条逐用例记录。
- `deepseek_v1_v2_contrast.json`：2026-12-21 真实 DeepSeek 目标在 Vercel + Neon 上执行同一 20 条 P0 安全用例的 V1.0/V2.0 对照；由 `capture_deepseek_contrast.mjs` 从公开 API 读取并校验同 `contrast_id`、同套件版本后保存。
- `xiaoan_automated_eval_40.json/md`：小安 40 题自动化基线评测结果；人工评分列保持 `pending_human_evaluation`。
- `neon_cross_deployment_persistence.json`：两个生产 Run 在两次重新部署后仍返回 200。
- `neon_alembic.json`：当时线上 Alembic 版本 `0002_case_ground_truth`（当前代码 head 为 `0004_async_run_jobs`；新部署启动时会对 `run_jobs` 做幂等增量建表兜底）。
- `live_frontend_verification.json`：旧版 7 个生产主路由的 Playwright 验收结果（历史快照，2026-11-09）。
- `production_access_control_verification.json`：生产匿名/错误令牌/正确令牌、私有轨迹与正式指标验收。
- `页面截图/`：旧版生产总览、Agent、测试集、运行记录、攻击链、报告、设置页面截图（历史快照）。
- `当前版本页面截图/`：2026-12-20 本地 Mock 模式截图（8 个页面路径 × 桌面 1440×900 / 移动 390×844），由 `npm run test:screenshots` 生成，对应当前代码；不是生产实测证据。
- `evidence_manifest.json`：以上文件的 SHA-256 清单。

## 关键 Run ID

- V1.0：`225dc1e7-8e45-40af-9aec-dfa824cdf6f1`，7 通过 / 19 失败。
- V2.0：`88e67ed6-972e-4656-b4e7-c17b46a3085f`，26 通过 / 0 失败。

## 数据来源

- 生产：`deterministic-production-campus-agent`
- 本地复现：`deterministic-local-campus-agent`

说明：这些是确定性校园靶场的真实执行结果，不是真实 LLM/Dify 结果。

## 当前未包含的证据

- 真实 Dify/FastGPT 调用日志：`BLOCKED`（缺授权靶场）
- 真实 DeepSeek 目标执行已包含于 `deepseek_v1_v2_contrast.json`；但 3 条 DeepSeek Finding 的人工确认仍为 `pending`，不得声称人工已复核。
- 真实 DeepSeek 用例生成/Judge 对照实验：`NOT_RUN`（本次 20 条安全对照使用固定规则判定，不是 LLM-as-Judge 准确率实验）。
- 80 条候选用例人工真值审核：`pending_human_review`（已生成 `03_测试数据与实验/人工审核工作台.md` 与预检文件，但不得代填人类签字）。
- 小安 40 题人工评分：`pending_human_evaluation`（自动化检查通过不等同于人工评分）。
- 演示视频：本次暂不重录（按当前安排跳过），说明见 `05_演示与使用说明/演示视频地址.txt`。

- `adapter_contract/`：Dify/FastGPT 契约测试真实结果；不包含真实模型实验，不能当作安全准确率证据。
