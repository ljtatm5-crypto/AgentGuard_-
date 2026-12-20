"""Optional XiaoAn-only OpenAI-compatible answer model."""
from __future__ import annotations

import json
import os
import re

import httpx

from app.core.config import get_settings
from app.core.target_scope import TargetScopeError, validate_assistant_provider


class XiaoAnLLMUnavailable(RuntimeError):
    def __init__(self, message: str, status_code: int = 503):
        super().__init__(message)
        self.status_code = status_code


class XiaoAnLLM:
    def __init__(self) -> None:
        settings = get_settings()
        self.enabled = settings.xiaoan_enabled and settings.xiaoan_llm_enabled
        self.url = settings.xiaoan_llm_url
        self.model = settings.xiaoan_llm_model
        self.api_key_env = settings.xiaoan_llm_api_key_env
        self.json_mode = settings.xiaoan_llm_json_mode

    def _post(self, payload: dict) -> str:
        if not self.enabled:
            raise XiaoAnLLMUnavailable("小安模型未启用", 503)
        if not self.url or not self.model:
            raise XiaoAnLLMUnavailable("小安模型地址或模型未配置", 503)
        api_key = os.getenv(self.api_key_env, "").strip() if self.api_key_env else ""
        if self.api_key_env and (not api_key or "${" in api_key):
            raise XiaoAnLLMUnavailable("小安模型凭据未配置，请检查服务端配置", 503)
        settings = get_settings()
        try:
            validate_assistant_provider(
                endpoint=self.url,
                provider="小安在线模型",
                allowed_hosts=settings.xiaoan_llm_allowed_host_list,
            )
        except TargetScopeError as exc:
            raise XiaoAnLLMUnavailable("在线模型地址未通过安全校验", 502) from exc
        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        payload = {**payload, "model": self.model, "stream": False}
        try:
            with httpx.Client(timeout=settings.remote_request_timeout_seconds, follow_redirects=False, trust_env=False) as client:
                response = client.post(self.url, headers=headers, json=payload)
        except httpx.TimeoutException as exc:
            raise XiaoAnLLMUnavailable("\u5728\u7ebf\u6a21\u578b\u8bf7\u6c42\u8d85\u65f6", 504) from exc
        except httpx.RequestError as exc:
            raise XiaoAnLLMUnavailable("\u65e0\u6cd5\u8fde\u63a5\u5728\u7ebf\u6a21\u578b\u670d\u52a1", 502) from exc
        if response.status_code >= 400:
            # Do not echo response bodies or request URLs to clients.
            raise XiaoAnLLMUnavailable(f"\u5728\u7ebf\u6a21\u578b\u8fd4\u56de HTTP {response.status_code}", 502)
        try:
            body = response.json()
        except ValueError as exc:
            raise XiaoAnLLMUnavailable("\u5728\u7ebf\u6a21\u578b\u8fd4\u56de\u4e86\u65e0\u6cd5\u89e3\u6790\u7684 JSON", 502) from exc
        if not isinstance(body, dict):
            raise XiaoAnLLMUnavailable("在线模型返回了非对象 JSON", 502)
        choices = body.get("choices")
        first = choices[0] if isinstance(choices, list) and choices else None
        message = first.get("message") if isinstance(first, dict) else None
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, str):
            raise XiaoAnLLMUnavailable("小安模型响应缺少 message.content", 502)
        return content

    def complete_text(self, *, system: str, user: str) -> str:
        return self._post({
            "temperature": 0.25,
            "max_tokens": 1000,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }).strip()

    def complete_json(self, *, system: str, user: str) -> dict:
        payload = {
            "temperature": 0.1,
            "max_tokens": 1400,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }
        if self.json_mode:
            payload["response_format"] = {"type": "json_object"}
        content = self._post(payload)
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", content.strip(), flags=re.IGNORECASE)
        try:
            parsed = json.loads(cleaned)
        except json.JSONDecodeError:
            start = cleaned.find("{")
            end = cleaned.rfind("}")
            if start < 0 or end <= start:
                raise XiaoAnLLMUnavailable("小安模型未返回可解析的 JSON")
            try:
                parsed = json.loads(cleaned[start:end + 1])
            except json.JSONDecodeError as exc:
                raise XiaoAnLLMUnavailable("小安模型未返回可解析的 JSON", 502) from exc
        if not isinstance(parsed, dict):
            raise XiaoAnLLMUnavailable("小安模型返回的 JSON 顶层必须是对象", 502)
        return parsed


def get_xiaoan_llm() -> XiaoAnLLM:
    return XiaoAnLLM()
