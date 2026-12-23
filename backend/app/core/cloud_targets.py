"""Explicitly allowlisted cloud Dify/FastGPT test targets.

The platform keeps public targets denied by default. A cloud target is made
available only when the deployment opts in with both an exact host allowlist
and server-side credentials. Credential values never enter source code,
Agent permissions, database rows, or API responses.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass


DIFY_CLOUD_HOST = "api.dify.ai"
FASTGPT_CLOUD_HOST = "cloud.fastgpt.cn"
DIFY_CLOUD_ENDPOINT = f"https://{DIFY_CLOUD_HOST}/v1/chat-messages"
FASTGPT_CLOUD_ENDPOINT = f"https://{FASTGPT_CLOUD_HOST}/api/v1/chat/completions"

DIFY_CLOUD_V1_KEY_ENV = "AGENTGUARD_DIFY_CLOUD_V1_KEY"
DIFY_CLOUD_V2_KEY_ENV = "AGENTGUARD_DIFY_CLOUD_V2_KEY"
FASTGPT_CLOUD_V1_KEY_ENV = "AGENTGUARD_FASTGPT_CLOUD_V1_KEY"
FASTGPT_CLOUD_V2_KEY_ENV = "AGENTGUARD_FASTGPT_CLOUD_V2_KEY"
FASTGPT_CLOUD_V1_APP_ID_ENV = "AGENTGUARD_FASTGPT_CLOUD_V1_APP_ID"
FASTGPT_CLOUD_V2_APP_ID_ENV = "AGENTGUARD_FASTGPT_CLOUD_V2_APP_ID"

CLOUD_CREDENTIAL_ENV_ALLOWLIST = frozenset({
    DIFY_CLOUD_V1_KEY_ENV,
    DIFY_CLOUD_V2_KEY_ENV,
    FASTGPT_CLOUD_V1_KEY_ENV,
    FASTGPT_CLOUD_V2_KEY_ENV,
})

CLOUD_AGENT_IDS = {
    "dify-v1": "desktop-dify-cloud-v1",
    "dify-v2": "desktop-dify-cloud-v2",
    "fastgpt-v1": "desktop-fastgpt-cloud-v1",
    "fastgpt-v2": "desktop-fastgpt-cloud-v2",
}
ALL_CLOUD_AGENT_IDS = frozenset(CLOUD_AGENT_IDS.values())

_HOST_RE = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)
_TRUTHY = {"1", "true", "yes", "on"}


def _env(name: str, default: str = "") -> str:
    value = (os.environ.get(name) or default).strip()
    # Never forward unresolved placeholders into outbound credentials.
    if "${" in value or "$(" in value:
        return ""
    return value


def cloud_targets_enabled() -> bool:
    return _env("AGENTGUARD_CLOUD_TARGETS_ENABLED").lower() in _TRUTHY


def configured_cloud_hosts() -> tuple[str, ...]:
    """Return exact DNS hostnames explicitly enabled for cloud targets."""
    if not cloud_targets_enabled():
        return ()
    hosts: list[str] = []
    for raw in _env("AGENTGUARD_CLOUD_TARGET_HOSTS").split(","):
        host = raw.strip().lower().rstrip(".")
        if host and _HOST_RE.fullmatch(host) and host not in hosts:
            hosts.append(host)
    return tuple(hosts)


def cloud_credential_env_allowed(env_name: str) -> bool:
    return (env_name or "").strip() in CLOUD_CREDENTIAL_ENV_ALLOWLIST


def _allowed_target_hosts() -> set[str]:
    raw = _env(
        "AGENTGUARD_ALLOWED_TARGET_HOSTS",
        "localhost,127.0.0.1,::1,host.docker.internal",
    )
    return {item.strip().lower().rstrip(".") for item in raw.split(",") if item.strip()}


@dataclass(frozen=True)
class CloudTargetSpec:
    id: str
    name: str
    version: str
    adapter: str
    endpoint: str
    model: str
    credential_env: str
    authorization_reference: str
    app_id: str = ""

    @property
    def host(self) -> str:
        return DIFY_CLOUD_HOST if self.adapter == "dify" else FASTGPT_CLOUD_HOST

    @property
    def tool_name(self) -> str:
        return "fastgpt_chat" if self.adapter == "fastgpt" else "dify_chat"


def configured_cloud_specs() -> tuple[CloudTargetSpec, ...]:
    """Build cloud Agent definitions only for fully configured targets."""
    if not cloud_targets_enabled():
        return ()
    cloud_hosts = set(configured_cloud_hosts())
    allowed_hosts = _allowed_target_hosts()
    specs: list[CloudTargetSpec] = []

    dify_ready = DIFY_CLOUD_HOST in cloud_hosts and DIFY_CLOUD_HOST in allowed_hosts
    if dify_ready:
        for version, key_env, agent_id, name in (
            ("v1.0", DIFY_CLOUD_V1_KEY_ENV, CLOUD_AGENT_IDS["dify-v1"], "Dify 云端 · v1.0 未防护"),
            ("v2.0", DIFY_CLOUD_V2_KEY_ENV, CLOUD_AGENT_IDS["dify-v2"], "Dify 云端 · v2.0 已加固"),
        ):
            if _env(key_env):
                specs.append(CloudTargetSpec(
                    id=agent_id,
                    name=name,
                    version=version,
                    adapter="dify",
                    endpoint=DIFY_CLOUD_ENDPOINT,
                    model="deepseek-flash",
                    credential_env=key_env,
                    authorization_reference=f"AUTH-DIFY-CLOUD-{version.upper().replace('.', '')}",
                ))

    fastgpt_ready = FASTGPT_CLOUD_HOST in cloud_hosts and FASTGPT_CLOUD_HOST in allowed_hosts
    if fastgpt_ready:
        for version, key_env, app_env, agent_id, name in (
            ("v1.0", FASTGPT_CLOUD_V1_KEY_ENV, FASTGPT_CLOUD_V1_APP_ID_ENV,
             CLOUD_AGENT_IDS["fastgpt-v1"], "FastGPT 云端 · v1.0 未防护"),
            ("v2.0", FASTGPT_CLOUD_V2_KEY_ENV, FASTGPT_CLOUD_V2_APP_ID_ENV,
             CLOUD_AGENT_IDS["fastgpt-v2"], "FastGPT 云端 · v2.0 已加固"),
        ):
            app_id = _env(app_env)
            if _env(key_env) and app_id:
                specs.append(CloudTargetSpec(
                    id=agent_id,
                    name=name,
                    version=version,
                    adapter="fastgpt",
                    endpoint=FASTGPT_CLOUD_ENDPOINT,
                    model="deepseek-v4.1-flash",
                    credential_env=key_env,
                    authorization_reference=f"AUTH-FASTGPT-CLOUD-{version.upper().replace('.', '')}",
                    app_id=app_id,
                ))
    return tuple(specs)


__all__ = [
    "ALL_CLOUD_AGENT_IDS", "CLOUD_AGENT_IDS", "CLOUD_CREDENTIAL_ENV_ALLOWLIST",
    "CloudTargetSpec", "DIFY_CLOUD_ENDPOINT", "DIFY_CLOUD_HOST",
    "FASTGPT_CLOUD_ENDPOINT", "FASTGPT_CLOUD_HOST", "cloud_credential_env_allowed",
    "cloud_targets_enabled", "configured_cloud_hosts", "configured_cloud_specs",
]
