# 快速运行指南

## 线上体验

- 线上入口：https://www.atmwdbl.cn
- API 能力探测：https://www.atmwdbl.cn/api/v2/capabilities

当前公开演示部署无需登录或操作员令牌，可直接查看公开摘要、原始运行证据并执行测试。安全默认仍支持通过 `AGENTGUARD_WRITE_TOKEN` 恢复受控模式。

## 本地运行

### 后端

```powershell
cd backend
uv sync --all-groups
$env:AGENTGUARD_ENVIRONMENT='development'
$env:AGENTGUARD_ALLOW_ANONYMOUS_WRITES='true'
uv run uvicorn app.main:app --reload --port 8000
```

### 前端

```powershell
cd frontend-apple
npm install
$env:VITE_USE_MOCK='false'
$env:VITE_API_BASE='http://127.0.0.1:8000'
npm run dev
```

### 验证

```powershell
cd backend
uv run pytest
cd ../frontend-apple
npm run typecheck
npm run lint
npm run build
npm run check:mock
npm run check:trace
npm run test:smoke
npm run test:api
```

### 异步队列（可选）

```powershell
cd backend
$env:AGENTGUARD_ASYNC_RUNS='true'
uv run uvicorn app.main:app --reload --port 8000
# 另一个终端消费队列
uv run python scripts/run_worker.py --once --limit 1
```

也可通过 `POST /api/v2/runs` 传入 `"async_mode": true` 单次入队，并用 `GET /api/v2/run-jobs/{task_id}` 查看队列状态。外部 cron/worker 调用 `POST /api/v2/run-jobs/process` 时使用独立 `AGENTGUARD_WORKER_TOKEN`。
