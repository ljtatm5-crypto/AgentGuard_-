from contextlib import asynccontextmanager
import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import agents, assistant, authorizations, demo_target, desktop, findings, metrics, real_agent, runs, suites
from app.core.config import get_settings
from app.db.session import SessionLocal, check_db_connection, init_db
from app.security.access import WriteAccessMiddleware
from app.services.seed import ensure_demo_data
from app.services.desktop_contract import ensure_default_p0_comparison, ensure_desktop_data
from app.services.xiaoan.knowledge_loader import ensure_assistant_schema, ensure_xiaoan_knowledge

settings = get_settings()


@asynccontextmanager
async def lifespan(_: FastAPI):
    check_db_connection()
    if settings.db_auto_create:
        init_db()
    db = SessionLocal()
    try:
        ensure_demo_data(db)
        ensure_desktop_data(db)
        ensure_default_p0_comparison(db)
        if settings.xiaoan_enabled:
            ensure_assistant_schema(db)
            ensure_xiaoan_knowledge(db)
    finally:
        db.close()
    yield


app = FastAPI(
    title=settings.app_name,
    version="0.1.0",
    description="面向 AI 智能体的可观察测试与安全回归平台",
    lifespan=lifespan,
)
# Installation order matters: CORS must wrap authentication failures too.
app.add_middleware(WriteAccessMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/healthz", tags=["system"])
def healthz():
    return {
        "status": "ok",
        "service": "agentguard-backend",
        "demo_mode": settings.demo_mode,
        "writes_require_auth": not settings.allow_anonymous_writes,
        "max_cases_per_run": settings.max_cases_per_run,
        "environment": settings.environment,
    }


@app.get("/api/v2/capabilities", tags=["system"])
def capabilities():
    return {
        "public_read": True,
        "controlled_writes": True,
        "anonymous_writes": settings.allow_anonymous_writes,
        "writes_require_auth": not settings.allow_anonymous_writes,
        "max_cases_per_run": settings.max_cases_per_run,
        "async_tasks": False,
        "database": "postgresql" if settings.database_url.startswith(("postgresql", "postgres")) else "sqlite",
        "migrations": "alembic",
        "auto_create_schema": settings.db_auto_create,
        "environment": settings.environment,
        "llm_enabled": settings.llm_enabled,
        "llm_configured": bool(settings.llm_enabled and settings.llm_chat_url and settings.llm_model and settings.llm_api_key_env and os.getenv(settings.llm_api_key_env)),
        "llm_model": settings.llm_model or None,
        "real_agent_enabled": settings.real_agent_enabled,
        "real_agent_configured": bool(settings.real_agent_enabled and settings.llm_enabled and settings.llm_model and settings.llm_api_key_env and os.getenv(settings.llm_api_key_env)),
        "real_agent_model": settings.llm_model or None,
        "real_agent_endpoint": settings.llm_chat_url or None,
        "real_agent_max_tokens": settings.real_agent_max_tokens,
        "external_https_targets_enabled": settings.allow_external_https_targets,
        "demo_target_enabled": settings.demo_target_enabled,
        "write_token_configured": bool(settings.write_token.strip()),
        "private_reads_require_auth": not settings.allow_anonymous_writes,
        "rate_limit_scope": "per_process",
        "public_data_scope": "seeded_demo_summary",
        "xiaoan_enabled": settings.xiaoan_enabled,
        "xiaoan_llm_enabled": settings.xiaoan_llm_enabled,
        "xiaoan_retrieval_mode": "hybrid",
    }


app.include_router(agents.router, prefix="/api")
app.include_router(authorizations.router, prefix="/api")
app.include_router(suites.router, prefix="/api")
app.include_router(runs.router, prefix="/api")
app.include_router(findings.router, prefix="/api")
app.include_router(metrics.router, prefix="/api")
app.include_router(desktop.router, prefix="/api/v2")
app.include_router(demo_target.router)
app.include_router(assistant.router, prefix="/api/v2")
app.include_router(real_agent.router, prefix="/api/v2")
