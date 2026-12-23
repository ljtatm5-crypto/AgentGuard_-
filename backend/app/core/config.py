from functools import lru_cache
import os
from pathlib import Path

from dotenv import dotenv_values
from pydantic import ValidationInfo, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_DIR = Path(__file__).resolve().parents[2]
_REPO_ROOT = _BACKEND_DIR.parent


def _is_project_env_key(key: str) -> bool:
    """Only load AgentGuard's own namespace from local .env files."""
    return str(key).startswith("AGENTGUARD_")


# Load local defaults once, in a single order: backend/.env wins over repo/.env.
# Only non-empty, project-scoped (AGENTGUARD_*) values are imported, so a stray
# DEEPSEEK_API_KEY / VERCEL_OIDC_TOKEN from another tool never enters this
# process. An explicitly exported process environment still wins.
def _load_local_env_files() -> None:
    values: dict[str, str] = {}
    for path in (_REPO_ROOT / ".env", _BACKEND_DIR / ".env"):
        if not path.exists():
            continue
        try:
            parsed = dotenv_values(path, interpolate=False)
        except OSError:
            continue
        for key, value in parsed.items():
            if not _is_project_env_key(str(key)):
                continue
            text = str(value or "").strip()
            # Do not expand or forward unresolved references such as ${DEEPSEEK_API_KEY};
            # dotenv interpolation is disabled so another tool's secret cannot be pulled in.
            if text and "${" not in text and "$(" not in text:
                values[str(key)] = text
    for key, value in values.items():
        os.environ.setdefault(key, value)


_load_local_env_files()

_PROJECT_DEEPSEEK_KEY_ENV = "AGENTGUARD_DEEPSEEK_API_KEY"
_LEGACY_DEEPSEEK_KEY_ENV = "DEEPSEEK_API_KEY"
_LEGACY_DEEPSEEK_KEY_SELECTORS = (
    "AGENTGUARD_LLM_API_KEY_ENV",
    "AGENTGUARD_XIAOAN_LLM_API_KEY_ENV",
)


def _upgrade_legacy_llm_key_wiring() -> None:
    """Bridge legacy process-level Vercel wiring to the project-scoped key.

    Local .env files still ignore DEEPSEEK_API_KEY. A process-level secret is
    adopted only when a deployment explicitly selected it through one of the
    legacy LLM selectors; those selectors are then normalized before validation.
    """
    selectors = [
        name
        for name in _LEGACY_DEEPSEEK_KEY_SELECTORS
        if (os.environ.get(name) or "").strip() == _LEGACY_DEEPSEEK_KEY_ENV
    ]
    if not selectors:
        return
    legacy = (os.environ.get(_LEGACY_DEEPSEEK_KEY_ENV) or "").strip()
    if not legacy or "${" in legacy or "$(" in legacy:
        return
    if not (os.environ.get(_PROJECT_DEEPSEEK_KEY_ENV) or "").strip():
        os.environ[_PROJECT_DEEPSEEK_KEY_ENV] = legacy
    for name in selectors:
        os.environ[name] = _PROJECT_DEEPSEEK_KEY_ENV


# Exact credential variable allowlists per assistant provider. Requiring an
# AGENTGUARD_ prefix alone would still let a misconfiguration point the model
# at AGENTGUARD_WRITE_TOKEN or AGENTGUARD_DATABASE_URL.
API_KEY_ENV_ALLOWLIST: dict[str, frozenset[str]] = {
    "llm_api_key_env": frozenset({_PROJECT_DEEPSEEK_KEY_ENV}),
    "xiaoan_llm_api_key_env": frozenset({
        "AGENTGUARD_DEEPSEEK_API_KEY",
        "AGENTGUARD_XIAOAN_LLM_KEY",
    }),
    "xiaoan_embedding_api_key_env": frozenset({"AGENTGUARD_XIAOAN_EMBEDDING_KEY"}),
}


class Settings(BaseSettings):
    app_name: str = "AgentGuard 智测盾"
    environment: str = "development"
    database_url: str = "sqlite:///./agentguard.db"
    cors_origins: str = "http://localhost:5173"
    demo_mode: bool = True
    allowed_target_hosts: str = "localhost,127.0.0.1,::1,host.docker.internal"
    llm_enabled: bool = False
    llm_chat_url: str = ""
    llm_model: str = ""
    llm_api_key_env: str = ""
    # Explicit allowlist for the judge/generation model (not a tested Agent target).
    llm_allowed_hosts: str = ""
    llm_prompt_version: str = "judge-v1"
    # Public reads stay available, while every mutating request is denied by
    # default unless an operator token is supplied. Local test/demo runs can
    # opt into anonymous writes explicitly.
    allow_anonymous_writes: bool = False
    write_token: str = ""
    write_rate_limit_per_minute: int = 30
    max_request_bytes: int = 1_048_576
    max_cases_per_run: int = 40
    # Campus runs commit in batches; DeepSeek runs commit one case at a time
    # inside run_execution.py. Pending rows are still persisted before execution.
    run_batch_size: int = 40
    async_runs: bool = False
    async_max_cases_per_run: int = 200
    async_job_max_attempts: int = 3
    async_job_lease_seconds: int = 180
    worker_token: str = ""
    remote_request_timeout_seconds: float = 30.0
    audit_log_enabled: bool = True
    db_auto_create: bool = True
    db_pool_size: int = 5
    db_max_overflow: int = 5
    db_pool_recycle_seconds: int = 300
    # 小安与“被测 Agent”完全独立配置，避免复用目标网关授权。
    xiaoan_enabled: bool = True
    xiaoan_llm_enabled: bool = False
    xiaoan_llm_url: str = ""
    xiaoan_llm_model: str = ""
    xiaoan_llm_api_key_env: str = ""
    xiaoan_llm_allowed_hosts: str = ""
    xiaoan_llm_json_mode: bool = True
    xiaoan_embedding_url: str = ""
    xiaoan_embedding_model: str = ""
    xiaoan_embedding_api_key_env: str = ""
    xiaoan_embedding_allowed_hosts: str = ""
    xiaoan_embedding_dimensions: int = 256
    xiaoan_max_context_chars: int = 12000
    xiaoan_rate_limit_per_minute: int = 20
    xiaoan_knowledge_version: str = "2026.11-p0"

    model_config = SettingsConfigDict(
        env_prefix="AGENTGUARD_",
        extra="ignore",
    )

    @field_validator("llm_api_key_env", "xiaoan_llm_api_key_env", "xiaoan_embedding_api_key_env")
    @classmethod
    def _validate_project_key_env(cls, value: str, info: ValidationInfo) -> str:
        normalized = (value or "").strip()
        if not normalized:
            return normalized
        allowed = API_KEY_ENV_ALLOWLIST.get(str(info.field_name), frozenset())
        if normalized not in allowed:
            raise ValueError(
                f"{info.field_name} 只允许使用专用项目密钥变量：{', '.join(sorted(allowed))}"
            )
        return normalized

    @property
    def cors_origin_list(self) -> list[str]:
        return [item.strip() for item in self.cors_origins.split(",") if item.strip()]

    @property
    def allowed_target_host_list(self) -> list[str]:
        return [item.strip().lower() for item in self.allowed_target_hosts.split(",") if item.strip()]

    @property
    def llm_allowed_host_list(self) -> list[str]:
        return [item.strip().lower() for item in self.llm_allowed_hosts.split(",") if item.strip()]

    @property
    def xiaoan_llm_allowed_host_list(self) -> list[str]:
        return [item.strip().lower() for item in self.xiaoan_llm_allowed_hosts.split(",") if item.strip()]

    @property
    def xiaoan_embedding_allowed_host_list(self) -> list[str]:
        return [item.strip().lower() for item in self.xiaoan_embedding_allowed_hosts.split(",") if item.strip()]


@lru_cache
def get_settings() -> Settings:
    _upgrade_legacy_llm_key_wiring()
    return Settings()
