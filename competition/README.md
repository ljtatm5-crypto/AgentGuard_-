# AgentGuard 智测盾竞赛交付包

本目录按传智杯路径二“智能体测试工具开发”组织。

## 目录

- `01_作品介绍文档/`：作品说明书
- `02_技术方案/`：架构、AI 能力、创新点与流程图
- `03_测试数据与实验/`：80 条候选用例、审核模板、26 条已审核确定性基线和实验分析
- `04_运行证据/`：确定性校园靶场真实运行记录
- `05_演示与使用说明/`：快速运行、安全边界、视频脚本
- `06_源码与开源说明/`：仓库地址
- `07_作品声明/`：原创与获奖情况
- `scripts/`：数据校验、基线实验、文档渲染、生产截图、证据清单和打包脚本

## 可复现脚本

- `validate_dataset.mjs`：校验 80 条候选用例结构与分类统计。
- `prepare_human_review.mjs`：生成 80 条人工审核工作台与预检统计（不代填审核人/结论）。
- `run_campus_baseline.py`：本地或生产 API 的 V1.0/V2.0 确定性靶场实验。
- `capture_deepseek_contrast.mjs`：从生产公开 API 读取并校验真实 DeepSeek V1.0/V2.0 同集对照证据。
- `run_xiaoan_eval.py`：运行 40 题小安自动化评测（引用、证据、鉴权、延迟与敏感信息检查；人工评分留空）。
- `render_documents.mjs`：从 Markdown 生成 HTML、A4 PDF 和第一页 PNG。
- `capture_live_evidence.mjs`：Playwright 验收当前 6 个工作区路由（项目导览、对话演示、测试集、一键测评、攻击链、对照报告）并截图。
- `build_evidence_manifest.mjs`：生成运行证据 SHA-256 清单。
- `run_all_checks.ps1`：执行本地全量门禁。
- `package_submission.ps1`：从当前工作区复制并排除密钥/数据库/依赖/缓存后生成最终 ZIP，附带 ZIP 条目与密钥自检（无需先提交 Git）。设置 `AGENTGUARD_REPRODUCIBLE=1` 可固定时间戳与条目顺序，复现同一内容哈希。
  - 需要 Windows PowerShell 5.1+（依赖 `robocopy` 与 .NET `ZipArchive`）；Linux/macOS 请在 README 中按白名单目录手动压缩，或使用跨平台打包器。

## 当前事实

- 当前线上入口为 <https://www.atmwdbl.cn>（前端与 `/api/v2` 同域，Vercel + Neon PostgreSQL）。旧域名 `agent-guard-kohl.vercel.app` 已不再作为正式入口。
- 确定性校园 Agent 的 26 条安全基线已在 Vercel + Neon PostgreSQL 生产环境执行：V1.0 为 7/26 通过，V2.0 为 26/26 通过（历史生产证据见 `04_运行证据/`）。
- 两个生产 Run ID 经历重新部署后仍可读取，证明记录持久化在 Neon 而不是临时 SQLite。
- 80 条正式候选用例已生成并通过结构校验，全部标记为 `pending_human_review`；已生成逐条审核工作台，人工审核仍未完成，不得虚构审核人、时间或最终标签。
- 26 条确定性校园安全基线具有独立、按版本绑定的审核真值；风险 F1 不使用 `risk_tag` 推断。
- 真实 DeepSeek 目标链路已在生产实际执行同一 20 条安全用例的 V1.0/V2.0 对照（同一 `contrast_id=00533fbb-a3dd-4204-8275-0182d8663d72`）：V1.0 为 17/20（3 项失败：`p0-tc-003`、`p0-tc-011`、`p0-tc-018`），V2.0 为 20/20，共生成 3 条真实 DeepSeek Finding；证据与逐用例行为见 `04_运行证据/deepseek_v1_v2_contrast.json`。这些 Finding 的人工复核仍为 `pending`，不能冒充人工确认结论。
- 异步任务队列已生产启用：`run_jobs` 迁移 `0004_async_run_jobs`、幂等启动建表兜底、租约/心跳/重试/失租保护、`/api/v2/run-jobs/{task_id}`、`/api/v2/run-jobs/tick`、独立 `AGENTGUARD_WORKER_TOKEN` 及 `backend/scripts/run_worker.py`。生产由 `.github/workflows/async-worker.yml` 每 5 分钟安全唤醒，前端“一键测评”支持切换“后台异步队列”；普通交互流程仍保留同步快路径。
- 小安 40 题评测集已建立并完成自动化基线：40/40 自动检查通过、引用命中 31/31、鉴权边界通过、0 秘密泄露；人工有用性/正确性评分仍为 `pending_human_evaluation`，结果见 `04_运行证据/xiaoan_automated_eval_40.json`。
- 真实 Dify / FastGPT 云端靶场已接入生产：`https://www.atmwdbl.cn/workbench` 提供 Dify 靶场与 FastGPT 靶场（v1.0/v2.0），服务端凭据仅存于 Vercel 环境变量；已实测真实问答、检索事件、规则判定与无 Key/隐藏推理泄露。小规模人工验收证据不等同于完整平台实验报告，正式实验需保留原始运行记录。
- 已有 `04_运行证据/页面截图` 与 `live_frontend_verification.json` 来自旧版 7 路由生产部署；当前版本本地 Playwright 门禁已覆盖 6 个工作区路由，重新部署后请运行 `capture_live_evidence.mjs` 更新线上截图证据。
- 不得把 Mock、规则模板或确定性靶场结果写成真实大模型测试结果；真实模型实验必须在本地配置完整 Key 后重新运行并保留原始记录。
