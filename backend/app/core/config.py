from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv
from pydantic_settings import BaseSettings, SettingsConfigDict

# Load local .env values before model providers read named credential env vars.
load_dotenv(Path(__file__).resolve().parents[2] / ".env", override=False)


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
    llm_allowed_hosts: str = "api.deepseek.com"
    llm_timeout_seconds: float = 60.0
    llm_max_tokens: int = 1800
    llm_temperature: float = 0.0
    llm_prompt_version: str = "judge-v1"
    real_agent_enabled: bool = False
    real_agent_max_tokens: int = 700
    semantic_judge_enabled: bool = True
    # Hybrid external target policy: public OpenAI-compatible targets require
    # HTTPS plus denylist/SSRF checks, while local loopback targets and the
    # built-in demo target remain available for self-hosted demos.
    allow_external_https_targets: bool = True
    demo_target_enabled: bool = True
    external_target_max_response_bytes: int = 1_048_576
    # Public reads stay available, while every mutating request is denied by
    # default unless an operator token is supplied. Local test/demo runs can
    # opt into anonymous writes explicitly.
    allow_anonymous_writes: bool = False
    write_token: str = ""
    write_rate_limit_per_minute: int = 30
    max_request_bytes: int = 1_048_576
    max_cases_per_run: int = 40
    # One production commit per run avoids six Neon round-trips for a 26-case
    # suite; pending rows are still persisted before execution starts.
    run_batch_size: int = 40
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
        env_file=".env",
        env_prefix="AGENTGUARD_",
        extra="ignore",
    )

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
    return Settings()
