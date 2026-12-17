"""独立运行的 AgentGuard 内置演练靶场入口。

可执行：``uvicorn app.demo_target_app:app --port 8010``。
仅挂载标准 OpenAI 兼容演练路由与健康检查，用于真跨进程演示。
"""
from __future__ import annotations

from fastapi import FastAPI

from app.api.demo_target import router as demo_target_router


app = FastAPI(
    title="AgentGuard Demo Target",
    version="1.0.0",
    description="内置 OpenAI 兼容双版本演练靶场（v1 漏洞版 / v2 防护版）。",
)


@app.get("/healthz", tags=["system"])
def healthz() -> dict[str, str]:
    return {"status": "ok", "service": "agentguard-demo-target"}


app.include_router(demo_target_router)