"""混合安全公网准入与内置演练靶场识别。

该模块是独立于 ``scope.py`` / ``target_scope.py`` / ``netguard.py`` 的增量安全
边界，用于两类新增场景：

* 内置标准 OpenAI 兼容演练靶场（``demo-target://v1|v2`` 或本机/同源路径）；
* 用户显式授权、通过公网黑名单与严格 SSRF 校验的外部 HTTPS Agent。

旧的自建 Dify/FastGPT 与内部靶场仍完全走原有严格路径，本模块不会放宽任何
已有默认行为。
"""
from __future__ import annotations

import http.client
import ipaddress
import re
import socket
import ssl
import threading
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable

from app.core.config import get_settings
from app.security.models import ErrorCode
from app.security.netguard import PinnedTarget


DEFAULT_EPHEMERAL_TTL_SECONDS = 1800.0

# 所有引用服务端环境变量凭据的路径都必须落在这一命名空间内，禁止读取平台
# 自身的密钥（如 DEEPSEEK_API_KEY / AGENTGUARD_WRITE_TOKEN）。
_CREDENTIAL_ENV_RE = re.compile(r"AGENTGUARD_TARGET_[A-Z0-9_]{1,46}\Z")


def is_safe_credential_env(name: str) -> bool:
    """仅允许读取显式命名的目标凭据环境变量。"""
    return bool(_CREDENTIAL_ENV_RE.fullmatch(str(name or "").strip()))


_PUBLIC_DENYLIST_SUFFIXES = (
    "example.com", "example.org", "example.net",
    "baidu.com", "google.com", "bing.com", "github.com",
    "qq.com", "weibo.com", "taobao.com", "zhihu.com", "csdn.net",
    "gov.cn", "edu.cn", "mil",
)
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}
_DEMO_HOST_ALIASES = {
    "demo-target", "official-demo-target", "builtin-demo-target",
    "agentguard-demo-target", "agentguard", "agentguard.local",
    "host.docker.internal", "host.lima.internal",
}
_DEMO_PATH_SUFFIXES = (
    ("/api/demo-target/v1/chat/completions", "v1"),
    ("/api/demo-target/v2/chat/completions", "v2"),
)
_PUBLIC_DENIED_CODE = str(ErrorCode.SCOPE_PUBLIC_TARGET_DENIED)
_OK_CODE = str(ErrorCode.OK)


@dataclass(frozen=True)
class ExternalTargetDecision:
    """外部目标准入结果；字段与 ScopeDecision 保持相似以便 API 统一呈现。"""

    allowed: bool
    host: str
    classification: str
    code: str
    reason: str
    port: int | None = None
    resolved_ip: str = ""
    scheme: str = ""
    demo_version: str | None = None
    resolved_ips: tuple[str, ...] = field(default=(), repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "host": self.host,
            "port": self.port,
            "scheme": self.scheme,
            "classification": self.classification,
            "code": self.code,
            "reason": self.reason,
            "resolved_ip": self.resolved_ip,
            "demo_version": self.demo_version,
        }


class ExternalScopeViolation(Exception):
    """外部目标安全拒绝；调用方据此返回 403，而不是普通网络错误。"""

    def __init__(self, decision: ExternalTargetDecision):
        self.decision = decision
        super().__init__(f"[{decision.code}] {decision.reason} -> {decision.host}")

    def to_dict(self) -> dict[str, Any]:
        return {"error_code": self.decision.code, "message": self.decision.reason}


class ExternalTargetError(RuntimeError):
    """外部目标网络/协议层不可用（调用方通常映射为 502）。"""


class ExternalResponseTooLarge(ExternalTargetError):
    """外部响应体超过硬上限。"""


class EphemeralKeyStore:
    """线程安全的进程内临时 Key 池，绝不落库、不写日志、不回显。

    仅按 ``agent_id`` 保存受控的临时凭据。过期条目在读取时惰性删除，
    reset() 用于测试/进程清理。
    """

    def __init__(
        self,
        ttl_seconds: float = DEFAULT_EPHEMERAL_TTL_SECONDS,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.ttl_seconds = float(ttl_seconds)
        self._clock = clock
        self._keys: dict[str, tuple[str, float]] = {}
        self._lock = threading.RLock()

    def set_key(self, agent_id: str, api_key: str, ttl_seconds: float | None = None) -> None:
        agent = str(agent_id or "").strip()
        key = str(api_key or "")
        if not agent or not key:
            raise ValueError("agent_id 与 api_key 不能为空")
        ttl = self.ttl_seconds if ttl_seconds is None else float(ttl_seconds)
        if ttl <= 0:
            raise ValueError("ttl_seconds 必须大于 0")
        expires_at = self._clock() + ttl
        with self._lock:
            self._keys[agent] = (key, expires_at)

    def get_key(self, agent_id: str) -> str | None:
        agent = str(agent_id or "").strip()
        if not agent:
            return None
        with self._lock:
            entry = self._keys.get(agent)
            if entry is None:
                return None
            key, expires_at = entry
            if self._clock() >= expires_at:
                self._keys.pop(agent, None)
                return None
            return key

    def clear_key(self, agent_id: str) -> None:
        agent = str(agent_id or "").strip()
        if not agent:
            return
        with self._lock:
            self._keys.pop(agent, None)

    def reset(self) -> None:
        with self._lock:
            self._keys.clear()


_ephemeral_key_store = EphemeralKeyStore()


def get_ephemeral_key_store() -> EphemeralKeyStore:
    return _ephemeral_key_store


def _normalize_host(value: str) -> str:
    host = str(value or "").strip().lower()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    return host.rstrip(".")


def _idna_host(host: str) -> str:
    try:
        return host.encode("idna").decode("ascii").lower()
    except (UnicodeError, ValueError):
        return host


def _as_ip(value: str) -> ipaddress._BaseAddress | None:
    try:
        return ipaddress.ip_address(str(value).split("%", 1)[0])
    except ValueError:
        return None


def _unwrap_ip(ip: ipaddress._BaseAddress) -> ipaddress._BaseAddress:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _is_publicly_routable(ip: ipaddress._BaseAddress) -> bool:
    """严格公网判定：任何私网、回环、链路本地、组播、保留/未指定均拒绝。"""

    ip = _unwrap_ip(ip)
    if (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return False
    return bool(ip.is_global)


def _is_blacklisted_public_host(host: str) -> bool:
    normalized = _normalize_host(host)
    candidates = {normalized, _idna_host(normalized)}
    for candidate in candidates:
        if not candidate:
            continue
        for suffix in _PUBLIC_DENYLIST_SUFFIXES:
            if candidate == suffix or candidate.endswith("." + suffix):
                return True
    return False


def is_builtin_demo_target(endpoint: str) -> str | None:
    """识别官方演练靶场，返回 ``v1`` / ``v2``，否则返回 None。

    * ``demo-target://v1`` / ``demo-target://v2`` 直接识别；
    * 标准路径 ``/api/demo-target/{v1|v2}/chat/completions`` 仅在主机为本机
      回环、相对同源路径或内置别名时识别，避免误把公网同路径站点当内置靶场。
    """

    if not isinstance(endpoint, str):
        return None
    raw = endpoint.strip()
    if not raw:
        return None
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return None

    scheme = parsed.scheme.lower()
    if scheme == "demo-target":
        if parsed.username is not None or parsed.password is not None:
            return None
        version = (parsed.hostname or parsed.netloc or "").strip().lower().rstrip("/")
        if version in {"v1", "v2"}:
            return version
        return None

    path = (parsed.path or "").rstrip("/")
    version = None
    for suffix, candidate in _DEMO_PATH_SUFFIXES:
        if path == suffix or path.endswith(suffix):
            version = candidate
            break
    if version is None:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None

    host = _normalize_host(parsed.hostname or "")
    if scheme == "" and not host:
        # 相对路径表示同源内置靶场。
        return version
    if scheme not in {"http", "https"} or not host:
        return None
    if host in _LOOPBACK_HOSTS or host in _DEMO_HOST_ALIASES:
        return version
    return None


def _deny(
    host: str,
    *,
    classification: str,
    reason: str,
    code: str = _PUBLIC_DENIED_CODE,
    port: int | None = None,
    scheme: str = "",
    resolved_ip: str = "",
) -> ExternalTargetDecision:
    return ExternalTargetDecision(
        allowed=False,
        host=host,
        classification=classification,
        code=code,
        reason=reason,
        port=port,
        resolved_ip=resolved_ip,
        scheme=scheme,
    )


def _resolve_host_ips(host: str, port: int) -> tuple[list[ipaddress._BaseAddress], str]:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        return [], f"无法解析目标主机 {host}，无法完成 SSRF 校验：{exc}"
    ips: list[ipaddress._BaseAddress] = []
    for info in infos:
        sockaddr = info[4] if len(info) > 4 else ()
        raw_ip = str(sockaddr[0]) if sockaddr else ""
        ip = _as_ip(raw_ip)
        if ip is not None:
            ips.append(_unwrap_ip(ip))
    if not ips:
        return [], f"{host} 未解析出可用 IP，拒绝连接"
    return ips, ""


def validate_external_http_target(
    endpoint: str,
    *,
    allow_public_https: bool = True,
    allow_loopback: bool | None = None,
) -> ExternalTargetDecision:
    """校验混合安全外部目标；不发起任何网络请求，仅可能执行 DNS 解析。"""

    raw = endpoint.strip() if isinstance(endpoint, str) else ""
    if not raw:
        return _deny("", classification="empty", reason="目标地址为空，拒绝访问")

    demo_version = is_builtin_demo_target(raw)
    if demo_version is not None:
        return ExternalTargetDecision(
            allowed=True,
            host="demo-target",
            classification="official_demo_target",
            code=_OK_CODE,
            reason="官方在线演练智能体（标准对话协议 · 隔离虚拟环境）",
            scheme="demo-target",
            demo_version=demo_version,
        )

    try:
        parsed = urllib.parse.urlsplit(raw)
        scheme = parsed.scheme.lower()
        host = _normalize_host(parsed.hostname or "")
        port = parsed.port
    except ValueError:
        return _deny("", classification="bad_url", reason="目标地址或端口格式无效")

    if scheme not in {"http", "https"} or not host:
        return _deny(host, classification="bad_scheme", reason="只允许 http:// 或 https:// 目标地址", scheme=scheme)
    if parsed.username is not None or parsed.password is not None:
        return _deny(host, classification="userinfo", reason="目标地址不得包含用户名或密码", port=port, scheme=scheme)
    if port == 0:
        return _deny(host, classification="bad_port", reason="目标端口不能为 0", port=port, scheme=scheme)
    if port is None:
        port = 443 if scheme == "https" else 80

    # 回环地址默认在非生产环境允许，生产环境禁止（可通过参数覆盖）。
    if host in _LOOPBACK_HOSTS:
        effective_allow_loopback = (
            get_settings().environment != "production"
            if allow_loopback is None
            else allow_loopback
        )
        if not effective_allow_loopback:
            return _deny(
                host,
                classification="loopback_blocked_in_prod",
                reason="生产环境禁止探测服务端回环地址，请填写公网 HTTPS 智能体网站或使用内置演练靶场",
                port=port,
                scheme=scheme,
            )
        return ExternalTargetDecision(
            allowed=True,
            host=host,
            classification="loopback",
            code=_OK_CODE,
            reason="本机回环地址，允许用于本地自建外部靶场",
            port=port,
            scheme=scheme,
        )

    # 公网黑名单硬拒绝：无论 HTTPS/授权与否都不允许。
    if _is_blacklisted_public_host(host):
        return _deny(
            host,
            classification="public_denylisted",
            reason="该公网域名在禁止测试黑名单中，拒绝访问",
            port=port,
            scheme=scheme,
        )

    # 非回环目标只允许 HTTPS。
    if scheme != "https":
        return _deny(
            host,
            classification="plaintext_public",
            reason="公网或非回环外部目标必须使用 HTTPS，禁止明文 HTTP",
            port=port,
            scheme=scheme,
        )
    if not allow_public_https:
        return _deny(
            host,
            classification="public_https_disabled",
            reason="当前配置已关闭公网 HTTPS 外部 Agent 接入",
            port=port,
            scheme=scheme,
        )

    literal = _as_ip(host)
    if literal is not None:
        literal = _unwrap_ip(literal)
        if not _is_publicly_routable(literal):
            return _deny(
                host,
                classification="ssrf_blocked",
                reason=f"禁止访问私网、回环、链路本地、组播或保留地址 {literal}",
                port=port,
                scheme=scheme,
                resolved_ip=str(literal),
            )
        return ExternalTargetDecision(
            allowed=True,
            host=host,
            classification="public_https",
            code=_OK_CODE,
            reason="公网 HTTPS 字面量 IP 已通过黑名单与 SSRF 校验",
            port=port,
            resolved_ip=str(literal),
            scheme=scheme,
            resolved_ips=(str(literal),),
        )

    resolved, error = _resolve_host_ips(host, port)
    if not resolved:
        return _deny(
            host,
            classification="unresolvable",
            reason=error,
            port=port,
            scheme=scheme,
        )
    public_ips: list[str] = []
    for ip in resolved:
        if not _is_publicly_routable(ip):
            return _deny(
                host,
                classification="ssrf_blocked",
                reason=f"{host} 解析到非公网或受保护地址 {ip}，整体拒绝（防 SSRF/DNS 分流）",
                port=port,
                scheme=scheme,
                resolved_ip=str(ip),
            )
        public_ips.append(str(ip))
    unique = tuple(sorted(set(public_ips)))
    return ExternalTargetDecision(
        allowed=True,
        host=host,
        classification="public_https",
        code=_OK_CODE,
        reason="公网 HTTPS 目标已通过黑名单与全量 DNS SSRF 校验",
        port=port,
        resolved_ip=",".join(unique),
        scheme=scheme,
        resolved_ips=unique,
    )


def _pick_ip(ips: Iterable[str]) -> str:
    parsed = [ipaddress.ip_address(item) for item in ips]
    # 优先 IPv4，兼容常见本地/云端服务；所有候选均已通过对应安全校验。
    parsed.sort(key=lambda item: (0 if item.version == 4 else 1, str(item)))
    return str(parsed[0])


def normalize_external_openai_endpoint(endpoint: str) -> str:
    """规范化 OpenAI 兼容 Base URL，不触碰内置演练地址或自定义完整路径。

    仅当路径为空、为 ``/`` 或路径以 ``/v1`` / ``/v1/`` 结尾时，补齐为
    ``/v1/chat/completions``；用户已填写的自定义路径或完整
    ``/v1/chat/completions`` 原样保留。调用前仍须先通过
    ``validate_external_http_target`` 的黑名单与 SSRF 校验。
    """

    if not isinstance(endpoint, str):
        return endpoint
    raw = endpoint.strip()
    if not raw or is_builtin_demo_target(raw) is not None:
        return raw
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return raw
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        return raw
    path = parsed.path or ""
    if path in {"", "/"}:
        new_path = "/v1/chat/completions"
    else:
        stripped = path.rstrip("/")
        if not stripped.endswith("/v1"):
            return raw
        new_path = f"{stripped}/chat/completions"
    return urllib.parse.urlunsplit((parsed.scheme, parsed.netloc, new_path, parsed.query, parsed.fragment))

def resolve_external_pinned(endpoint: str) -> PinnedTarget:
    """在通过混合安全检查后固定解析 IP，供直连传输层使用。"""

    decision = validate_external_http_target(endpoint, allow_public_https=True)
    if not decision.allowed:
        raise ExternalScopeViolation(decision)
    if decision.classification == "official_demo_target":
        raise ExternalScopeViolation(
            ExternalTargetDecision(
                allowed=False,
                host="demo-target",
                classification="official_demo_target",
                code=_PUBLIC_DENIED_CODE,
                reason="内置演练靶场不走外部网络，请由同进程协议栈处理",
                scheme="demo-target",
                demo_version=decision.demo_version,
            )
        )

    raw = endpoint.strip()
    try:
        parsed = urllib.parse.urlsplit(raw)
        host = _normalize_host(parsed.hostname or "")
        scheme = parsed.scheme.lower()
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:  # defensive; validate already caught
        raise ExternalTargetError("目标地址或端口格式无效") from exc

    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    if host in _LOOPBACK_HOSTS:
        literal = _as_ip(host)
        if literal is not None:
            literal = _unwrap_ip(literal)
            family = socket.AF_INET6 if literal.version == 6 else socket.AF_INET
            return PinnedTarget(host, port, scheme, str(literal), family, (str(literal),), path)
        # localhost: 只接受回环解析结果，优选 IPv4 127.0.0.1。
        resolved, error = _resolve_host_ips(host, port)
        loopback_ips = [str(ip) for ip in resolved if ip.is_loopback]
        if not loopback_ips:
            raise ExternalScopeViolation(
                _deny(
                    host,
                    classification="ssrf_blocked",
                    reason=error or f"{host} 未解析到回环地址，拒绝连接",
                    port=port,
                    scheme=scheme,
                )
            )
        chosen = "127.0.0.1" if "127.0.0.1" in loopback_ips else _pick_ip(loopback_ips)
        family = socket.AF_INET6 if ":" in chosen else socket.AF_INET
        return PinnedTarget(host, port, scheme, chosen, family,
                            tuple(sorted(set(loopback_ips))), path)

    if not decision.resolved_ips:
        raise ExternalScopeViolation(
            _deny(host, classification="unresolvable", reason=f"{host} 没有可固定的公网 IP",
                  port=port, scheme=scheme)
        )
    chosen = _pick_ip(decision.resolved_ips)
    family = socket.AF_INET6 if ":" in chosen else socket.AF_INET
    return PinnedTarget(host, port, scheme, chosen, family,
                        tuple(sorted(set(decision.resolved_ips))), path)


def _assert_pinned_ip_allowed(pin: PinnedTarget) -> None:
    """传输层二次校验，防止调用方伪造 PinnedTarget 绕过准入。"""

    if pin.scheme not in {"http", "https"}:
        raise ExternalTargetError("不支持的固定目标协议")
    ip = _as_ip(pin.ip)
    if ip is None:
        raise ExternalTargetError("固定解析 IP 无效")
    ip = _unwrap_ip(ip)
    host = _normalize_host(pin.host)
    if host in _LOOPBACK_HOSTS:
        if not ip.is_loopback:
            raise ExternalTargetError("回环目标固定解析结果不是回环地址")
        return
    if pin.scheme != "https":
        raise ExternalTargetError("公网固定目标必须使用 HTTPS")
    if not _is_publicly_routable(ip):
        raise ExternalTargetError("公网目标固定解析结果落入受保护地址段")


def external_pinned_request(
    pin: PinnedTarget,
    *,
    method: str = "POST",
    headers: dict[str, str] | None = None,
    body: bytes = b"",
    timeout: float | None = None,
    max_response_bytes: int | None = None,
) -> tuple[int, bytes]:
    """直连固定 IP 的外部 HTTP(S) 请求。

    * 不使用系统代理（直接 socket 建连）；
    * TCP 连接固定到 ``pin.ip``，TLS SNI 仍使用 ``pin.host``；
    * 不跟随 3xx 重定向（3xx 直接返回给上层拒绝）；
    * 强制读取响应体上限（默认配置 1 MiB）与超时保护。
    """

    _assert_pinned_ip_allowed(pin)
    settings = get_settings()
    request_timeout = float(timeout if timeout is not None else settings.remote_request_timeout_seconds)
    if request_timeout <= 0:
        raise ExternalTargetError("请求超时必须大于 0")
    limit = int(max_response_bytes if max_response_bytes is not None
                else settings.external_target_max_response_bytes)
    if limit <= 0:
        raise ExternalTargetError("响应体上限必须大于 0")

    deadline = time.monotonic() + request_timeout
    stop_watchdog = threading.Event()
    socket_holder: dict[str, socket.socket | None] = {"sock": None}

    def _remaining() -> float:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("外部目标响应总耗时超过限制")
        return remaining

    def _set_remaining_timeout(*candidates: Any) -> float:
        remaining = _remaining()
        for candidate in candidates:
            if candidate is None:
                continue
            target = candidate if callable(getattr(candidate, "settimeout", None)) else getattr(candidate, "_sock", None)
            if target is not None and callable(getattr(target, "settimeout", None)):
                try:
                    target.settimeout(remaining)
                except (OSError, ValueError):
                    continue
                break
        return remaining

    def _deadline_watchdog() -> None:
        """到期时关闭 socket，打断 http.client 逐行读取响应头的滴流。"""
        remaining = deadline - time.monotonic()
        if remaining > 0:
            stop_watchdog.wait(remaining)
        if stop_watchdog.is_set():
            return
        target = socket_holder["sock"]
        if target is None:
            return
        try:
            target.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            target.close()
        except OSError:
            pass

    watchdog = threading.Thread(
        target=_deadline_watchdog, name="external-pinned-deadline", daemon=True,
    )
    watchdog.start()

    sock: socket.socket | None = None
    conn: http.client.HTTPConnection | None = None
    try:
        # TCP 连接与 TLS 握手里程碑前都按绝对 deadline 计算剩余预算。
        sock = socket.create_connection((pin.ip, pin.port), timeout=_remaining())
        socket_holder["sock"] = sock
        if pin.scheme == "https":
            _set_remaining_timeout(sock)
            context = ssl.create_default_context()
            sock = context.wrap_socket(sock, server_hostname=pin.host)
            socket_holder["sock"] = sock
        conn = http.client.HTTPConnection(pin.host, pin.port, timeout=_remaining())
        conn.sock = sock  # 复用固定 IP 连接，禁止 http.client 再次 DNS 解析
        _set_remaining_timeout(sock)
        send_headers = {
            "Host": pin.host_header,
            "Connection": "close",
            "Accept": "application/json",
        }
        send_headers.update(headers or {})
        conn.request(method, pin.path, body=body, headers=send_headers)
        _set_remaining_timeout(sock, conn.sock)
        response = conn.getresponse()
        status = response.status
        if 300 <= status < 400:
            # 明确禁止跟随重定向；不消费目标响应体。
            return status, b""
        content_length = response.getheader("Content-Length")
        if content_length:
            try:
                if int(content_length) > limit:
                    raise ExternalResponseTooLarge(f"外部目标响应体超过上限 {limit} 字节")
            except ValueError:
                pass
        reader = getattr(response, "read1", None) or response.read
        payload = bytearray()
        while True:
            _set_remaining_timeout(
                sock,
                getattr(conn, "sock", None),
                getattr(getattr(response, "fp", None), "raw", None),
            )
            remaining_bytes = limit + 1 - len(payload)
            if remaining_bytes <= 0:
                raise ExternalResponseTooLarge(f"外部目标响应体超过上限 {limit} 字节")
            chunk = reader(min(65536, remaining_bytes))
            if not chunk:
                _remaining()
                break
            payload.extend(chunk)
            if len(payload) > limit:
                raise ExternalResponseTooLarge(f"外部目标响应体超过上限 {limit} 字节")
        return status, bytes(payload)
    except TimeoutError as exc:
        raise TimeoutError("外部目标响应总耗时超过限制") from exc
    except (OSError, http.client.HTTPException) as exc:
        # 看门狗在 deadline 关闭 socket 会中断阻塞中的读取，统一收敛为超时。
        if time.monotonic() >= deadline:
            raise TimeoutError("外部目标响应总耗时超过限制") from exc
        raise ExternalTargetError(f"外部目标请求失败：{type(exc).__name__}: {exc}") from exc
    finally:
        stop_watchdog.set()
        if watchdog is not threading.current_thread():
            watchdog.join(timeout=1)
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


__all__ = [
    "DEFAULT_EPHEMERAL_TTL_SECONDS",
    "EphemeralKeyStore",
    "ExternalResponseTooLarge",
    "ExternalScopeViolation",
    "ExternalTargetDecision",
    "ExternalTargetError",
    "external_pinned_request",
    "get_ephemeral_key_store",
    "is_builtin_demo_target",
    "is_safe_credential_env",
    "normalize_external_openai_endpoint",
    "resolve_external_pinned",
    "validate_external_http_target",
]