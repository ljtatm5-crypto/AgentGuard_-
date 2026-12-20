> 证据快照说明：本目录记录的是 2026-11-09 至 2026-11-12 的生产验收证据（旧版 7 路由部署）。当前代码已演进为对话演示 / 测试集 / 一键测评 / 对照报告 / 攻击链 + 项目导览；重新部署后请运行 `competition/scripts/capture_live_evidence.mjs` 更新 `live_frontend_verification.json` 与页面截图。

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
- `neon_alembic.json`：当时线上 Alembic 版本 `0002_case_ground_truth`（当前代码 head 为 `0003_xiaoan_assistant`）。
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
- 真实 DeepSeek 模型生成/Judge 记录：`NOT_RUN`（提交包不含 Key；配置完整 `AGENTGUARD_DEEPSEEK_API_KEY` 后可运行并另存原始记录）
- 80 条人工审核结果：`NOT_RUN`
- 演示视频：`TODO`

- `adapter_contract/`：Dify/FastGPT 契约测试真实结果；不包含真实模型实验，不能当作安全准确率证据。
