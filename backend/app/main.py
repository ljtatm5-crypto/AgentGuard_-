from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api import agents, assistant, authorizations, desktop, findings, metrics, runs, suites
from app.core.config import get_settings
from app.db.session import SessionLocal, check_db_connection, init_db
from app.security.access import WriteAccessMiddleware
from app.services.seed import ensure_demo_data
from app.services.desktop_contract import ensure_desktop_data
from app.services.run_queue import ensure_run_jobs_table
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
        ensure_run_jobs_table(db)
        if settings.xiaoan_enabled:
            ensure_assistant_schema(db)
            ensure_xiaoan_knowledge(db)
    finally:
        db.close()
    yield


app = FastAPI(
    title=settings.app_name,
    version="0.2.0",
    description="面向 AI 智能体的可观察测试与安全回归平台",
    lifespan=lifespan,
)

_HTTP_ERROR_CODES = {
    400: "bad_request", 401: "auth_required", 403: "forbidden", 404: "not_found",
    409: "conflict", 413: "request_too_large", 422: "contract_bad_type",
    429: "rate_limited", 502: "upstream_error", 503: "service_unavailable", 504: "upstream_timeout",
}


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(_: Request, exc: StarletteHTTPException):
    detail = exc.detail
    if isinstance(detail, str):
        message = detail
    elif isinstance(detail, dict) and isinstance(detail.get("message"), str):
        message = detail["message"]
    else:
        message = "请求处理失败"
    return JSONResponse(
        status_code=exc.status_code,
        content={"error_code": _HTTP_ERROR_CODES.get(exc.status_code, "http_error"), "message": message, "detail": detail},
        headers=getattr(exc, "headers", None),
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(_: Request, exc: RequestValidationError):
    fields = [".".join(str(part) for part in error.get("loc", [])) for error in exc.errors()]
    return JSONResponse(status_code=422, content={
        "error_code": "contract_bad_type",
        "message": "请求字段不符合接口要求",
        "detail": {"fields": fields},
    })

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
        "async_tasks": True,
        "async_runs_enabled": settings.async_runs,
        "async_max_cases_per_run": settings.async_max_cases_per_run,
        "async_worker_configured": bool(settings.worker_token.strip()),
        "database": "postgresql" if settings.database_url.startswith(("postgresql", "postgres")) else "sqlite",
        "migrations": "alembic",
        "auto_create_schema": settings.db_auto_create,
        "environment": settings.environment,
        "llm_enabled": settings.llm_enabled,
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
app.include_router(authorizations.router, prefix="/api/v2")
app.include_router(suites.router, prefix="/api")
app.include_router(runs.router, prefix="/api")
app.include_router(findings.router, prefix="/api")
app.include_router(metrics.router, prefix="/api")
app.include_router(desktop.router, prefix="/api/v2")
app.include_router(assistant.router, prefix="/api/v2")
