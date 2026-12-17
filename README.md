# AgentGuard 智测盾

面向 AI Agent 的安全测评、质量评估与回归验证平台。

当前版本已形成可运行的 P0 闭环：

`Agent 接入 → 测试集生成 → 批量执行 → 混合判定 → 轨迹审计 → 缺陷/攻击链 → 指标与回归`

产品定位是“主动测试 Agent 是否会做危险的事情，并验证修复效果”，不是替代运行时权限拦截系统。固定规则先判，LLM 只能补充语义建议，不能覆盖确定性结论。

开发环境默认使用前端 Mock、本地确定性模拟 Agent 和虚拟工具。生产站 `atmwdbl.cn` 已设置 `VITE_USE_MOCK=false`，前端调用真实 FastAPI 与 PostgreSQL；真实 Dify / FastGPT 模型实验仍需要授权靶场和凭据，未验证的能力不会标为已完成。

### 完成度口径

- **已开发**：代码、接口与自动化测试存在。
- **Mock 可演示**：确定性模拟器或前端 Mock 可以复现流程。
- **真实 API 已验证**：浏览器或契约测试实际调用后端 API 并通过。
- **真实 AI Agent 已验证**：真实 Dify / FastGPT 模型完成攻击、判定与回归实验。

仓库与竞赛材料必须分别标注这四个层级，禁止把 Mock 结果包装成真实模型效果。

## 目录

```text
agentguard/
├─ backend/                 FastAPI + SQLAlchemy + SQLite/PostgreSQL + Alembic
│  ├─ app/api/              Agent、测试集、运行、指标接口
│  ├─ app/models/           六类统一数据对象
│  ├─ app/services/         模拟 Agent、执行器、判定器、种子数据
│  ├─ migrations/           Alembic 数据库迁移
│  └─ tests/                API、安全与持久化测试
├─ frontend-apple/          React + TypeScript + MSW + 苹果毛玻璃桌面端
├─ docker-compose.yml       一键启动开发环境
└─ .env.example
```

## 本地启动

### 后端

需要 Python 3.11+。推荐使用 uv：

```powershell
cd backend
uv sync
uv run uvicorn app.main:app --reload --port 8000
```

启动后访问 <http://localhost:8000/docs>。

### 前端

需要 Node 18+：

```powershell
cd frontend-apple
npm install
npm run dev
```

访问 <http://127.0.0.1:5173>。默认 `VITE_USE_MOCK=true`，不要求后端启动；API 模式设置
`VITE_USE_MOCK=false`，Vite 会把 `/api` 代理到 `http://127.0.0.1:8000`。Mock 与真实后端统一使用
`/api/v2` 契约。

真实 API 模式下，公开摘要接口可匿名访问；原始轨迹、运行详情、攻击链、授权记录和写操作默认需要
`AGENTGUARD_WRITE_TOKEN`。在设置页输入操作员令牌后，令牌只保存在当前浏览器会话。
本地测试可显式设置 `AGENTGUARD_ALLOW_ANONYMOUS_WRITES=true`，生产环境禁止开启。

当前路由：`/overview`、`/agents`、`/test-suites`、`/runs`、`/runs/:id`、`/findings`、`/reports`、`/settings`。

GitHub Pages 演示：<https://ljtatm5-crypto.github.io/AgentGuard_-/>

### Docker

```powershell
docker compose up --build
```

## 第一条演示链路

1. 在“Agent 资产”页确认默认的校园智能助手。
2. 在“测试集”页生成/查看六类测试用例。
3. 在“执行任务”页启动一次批量运行。
4. 打开 `/runs/:id`，查看轨迹、工具权限判定和攻击链。
5. 在“报告”页查看通过率、风险检出率和修复前后对比占位。

## 小安教学助手

任意页面右下角点击“小安”，可基于当前页面获得操作教学、测试设计、轨迹解读、缺陷诊断和修复回归指导。小安拥有独立知识库与检索层，不读取被测 Agent 的知识库，也不会自动修改策略或宣称漏洞已经修复。

- 默认使用本地混合检索（关键词 + 本地哈希向量 + RRF），无需外部模型即可演示。
- 配置 `AGENTGUARD_XIAOAN_LLM_*` 后可启用独立问答模型；模型不可用时回退到本地 grounded 回答并明确标识。
- 配置 `AGENTGUARD_XIAOAN_EMBEDDING_*` 后可替换为真实 Embedding 服务。
- 私有 Run / Trace / Finding 诊断继续使用现有鉴权；基础教学聊天支持匿名限流。

设计与使用文档见 `docs/xiaoan/`。

## 自建 Dify / FastGPT 靶场

Dify 与 FastGPT 都已接入统一适配层。将目标主机加入 `AGENTGUARD_ALLOWED_TARGET_HOSTS`，
在服务端设置 API Key 环境变量，然后在 Agent 资产页选择“授权自建 Dify”或
“授权自建 FastGPT”，填写平台地址、凭据环境变量名、授权记录编号；FastGPT 还需要
服务端 `appId`。

- Dify：多轮会话复用服务端返回的 `conversation_id`，用例结束释放。
- FastGPT：同一用例复用稳定 `chatId`，`detail=true` 时尝试映射检索/工具事件。
- 两者都不跟随重定向、不走系统代理，并保留白名单、授权记录和 DNS 固定门禁。
- 不能从平台响应中获得的检索、工具或工作流节点，统一标记为不可观测，不补造轨迹。

接入文档：

- `docs/dify-target-runbook.md`
- `docs/fastgpt-target-runbook.md`
- `docs/multi-platform-adapter-matrix.md`

可选自建大模型通过 `AGENTGUARD_LLM_ENABLED`、`AGENTGUARD_LLM_CHAT_URL`、
`AGENTGUARD_LLM_MODEL` 和 `AGENTGUARD_LLM_API_KEY_ENV` 配置。AI 用例必须人工确认后保存；
语义判定只能补充规则不足，不能覆盖确定性结论。

## 分支流程

唯一允许的流程是 `feature/* → dev → main`。`dev` 就是 integration 分支；Git 不允许同时存在
`dev` 与 `dev/integration` 两个 ref，因此不使用会造成引用冲突的分支名。feature 必须先进入
`dev` 联调，后端测试、前端 Mock/API 路由检查、生产构建和人工 P0 闭环全部通过后，才能合并到
`main`。详见 `CONTRIBUTING.md`。

## 方案审阅结论

方案的 P0 范围和三人分工是一致的，数据对象、接口边界和演示链路足以直接开始开发。需要注意的不是方向性问题，而是执行纪律：先冻结 Schema、固定演示数据和判定 Prompt，再扩展 Coze、MCP、多智能体等 P2 能力；所有比赛指标必须由运行记录和人工复核表产生。
## P0 双版本对照与 DeepSeek 三触点

当前分支已落地一条可复现的 P0 演示链路：`P0 安全验证集 · 20 条（5 条盲测）`、漏洞版 v1.0 / 修复版 v2.0、`POST /api/v2/p0/run-comparison`、`POST /api/v2/runs/{task_id}/explanation`。DeepSeek 只用于红队候选生成、规则未覆盖时的语义补充和已记录证据的报告解释，不能覆盖确定性规则结论。

- 6 分钟演示路线：`frontend-apple/docs/P0_DEMO_RUNBOOK.md`
- 真实运行证据：`competition/04_运行证据/p0_evidence_manifest.json`
- DeepSeek 配置：`.env.example` 的 `AGENTGUARD_LLM_*` 段
- 本地验证结果：后端测试全通过；前端 typecheck、lint、production build 全通过；4G 限速下首屏内容约 0.47 秒可见
