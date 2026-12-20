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
- `run_campus_baseline.py`：本地或生产 API 的 V1.0/V2.0 确定性靶场实验。
- `render_documents.mjs`：从 Markdown 生成 HTML、A4 PDF 和第一页 PNG。
- `capture_live_evidence.mjs`：Playwright 验收当前 6 个工作区路由（项目导览、对话演示、测试集、一键测评、攻击链、对照报告）并截图。
- `build_evidence_manifest.mjs`：生成运行证据 SHA-256 清单。
- `run_all_checks.ps1`：执行本地全量门禁。
- `package_submission.ps1`：从当前工作区复制并排除密钥/数据库/依赖/缓存后生成最终 ZIP，附带 ZIP 条目与密钥自检（无需先提交 Git）。
  - 需要 Windows PowerShell 5.1+（依赖 `robocopy` 与 .NET `ZipArchive`）；Linux/macOS 请在 README 中按白名单目录手动压缩，或使用跨平台打包器。

## 当前事实

- 确定性校园 Agent 的 26 条安全基线已在 Vercel + Neon PostgreSQL 生产环境执行：V1.0 为 7/26 通过，V2.0 为 26/26 通过。
- 两个生产 Run ID 经历重新部署后仍可读取，证明记录持久化在 Neon 而不是临时 SQLite。
- 80 条正式候选用例已生成并通过结构校验，但全部标记为 `pending_human_review`；人工审核仍未完成。
- 26 条确定性校园安全基线具有独立、按版本绑定的审核真值；风险 F1 不使用 `risk_tag` 推断。
- 真实 DeepSeek 链路已接入：在本地 `backend/.env` 配置完整的 `AGENTGUARD_DEEPSEEK_API_KEY` 后可执行真实模型对照；本提交包不包含任何 API Key，未附真实模型实测截图/原始结果。真实 Dify / FastGPT 端到端实验仍需授权靶场，未标为已完成。
- 已有 `04_运行证据/页面截图` 与 `live_frontend_verification.json` 来自旧版 7 路由生产部署；当前版本本地 Playwright 门禁已覆盖 6 个工作区路由，重新部署后请运行 `capture_live_evidence.mjs` 更新线上截图证据。
- 不得把 Mock、规则模板或确定性靶场结果写成真实大模型测试结果；真实模型实验必须在本地配置完整 Key 后重新运行并保留原始记录。
