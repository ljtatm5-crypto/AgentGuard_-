import logging

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.security.access import SlidingWindowRateLimiter, WriteAccessMiddleware, audit_logger, is_operator_request


def make_client(*, token: str = "operator-secret", allow_anonymous: bool = False, limit: int = 30, audit_log_enabled: bool = False, environment: str = "test") -> TestClient:
    settings = Settings(
        environment=environment,
        allow_anonymous_writes=allow_anonymous,
        write_token=token,
        write_rate_limit_per_minute=limit,
        max_request_bytes=32,
        audit_log_enabled=audit_log_enabled,
    )
    app = FastAPI()
    app.add_middleware(
        WriteAccessMiddleware,
        settings_provider=lambda: settings,
        rate_limiter=SlidingWindowRateLimiter(),
    )

    @app.get("/read")
    def read():
        return {"ok": True}

    @app.post("/write")
    async def write(request: Request):
        await request.body()
        return {"ok": True}

    @app.post("/api/v2/agent/adaptive-test")
    async def adaptive_test(request: Request):
        await request.body()
        return {"ok": True}

    @app.get("/api/v2/runs/{task_id}")
    def private_read(task_id: str):
        return {"task_id": task_id, "raw": "demo evidence"}

    return TestClient(app)


def test_public_read_does_not_require_token():
    response = make_client().get("/read")
    assert response.status_code == 200


def test_write_requires_token():
    response = make_client().post("/write", json={})
    assert response.status_code == 401
    assert response.json()["error_code"] == "write_auth_required"


def test_write_rejects_invalid_token():
    response = make_client().post("/write", json={}, headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 403
    assert response.json()["error_code"] == "write_auth_invalid"


def test_write_accepts_valid_token():
    response = make_client().post(
        "/write", json={}, headers={"Authorization": "Bearer operator-secret"}
    )
    assert response.status_code == 200
    assert response.headers["x-request-id"]


def test_explicit_anonymous_mode_for_local_tests():
    response = make_client(allow_anonymous=True).post("/write", json={})
    assert response.status_code == 200


def test_public_demo_mode_opens_writes_and_private_reads_in_production():
    client = make_client(allow_anonymous=True, environment="production")
    assert client.post("/write", json={}).status_code == 200
    evidence = client.get("/api/v2/runs/demo-run")
    assert evidence.status_code == 200
    assert evidence.json()["raw"] == "demo evidence"


def test_anonymous_demo_writes_without_operator_visibility():
    settings = Settings(
        environment="development",
        allow_anonymous_writes=True,
        write_token="",
        audit_log_enabled=False,
    )
    app = FastAPI()
    app.add_middleware(WriteAccessMiddleware, settings_provider=lambda: settings)

    @app.post("/write")
    def write():
        return {"ok": True}

    @app.get("/visibility")
    def visibility(request: Request):
        return {"operator": is_operator_request(request)}

    client = TestClient(app)
    assert client.post("/write", json={}).status_code == 200
    assert client.get("/visibility").json() == {"operator": False}


def test_rate_limit_is_enforced():
    client = make_client(limit=1)
    headers = {"Authorization": "Bearer operator-secret"}
    assert client.post("/write", json={}, headers=headers).status_code == 200
    response = client.post("/write", json={}, headers=headers)
    assert response.status_code == 429
    assert response.headers["retry-after"]


def test_adaptive_test_has_stricter_rate_limit():
    client = make_client(limit=30)
    headers = {"Authorization": "Bearer operator-secret"}
    for _ in range(6):
        assert client.post("/api/v2/agent/adaptive-test", json={}, headers=headers).status_code == 200
    response = client.post("/api/v2/agent/adaptive-test", json={}, headers=headers)
    assert response.status_code == 429
    assert response.json()["error_code"] == "adaptive_rate_limited"
    assert response.headers["retry-after"]


def test_request_size_is_limited():
    response = make_client().post(
        "/write",
        content=b"x" * 40,
        headers={"Authorization": "Bearer operator-secret", "Content-Type": "application/json"},
    )
    assert response.status_code == 413


def test_cors_headers_cover_authentication_failures():
    settings = Settings(
        environment="test",
        allow_anonymous_writes=False,
        write_token="operator-secret",
        audit_log_enabled=False,
    )
    app = FastAPI()
    app.add_middleware(WriteAccessMiddleware, settings_provider=lambda: settings)
    app.add_middleware(CORSMiddleware, allow_origins=["https://demo.example"], allow_methods=["*"], allow_headers=["*"])

    @app.post("/write")
    def write():
        return {"ok": True}

    response = TestClient(app).post("/write", headers={"Origin": "https://demo.example"})
    assert response.status_code == 401
    assert response.headers["access-control-allow-origin"] == "https://demo.example"


def test_streamed_request_size_is_limited():
    def oversized_stream():
        yield b"x" * 20
        yield b"x" * 20

    response = make_client().post(
        "/write",
        content=oversized_stream(),
        headers={"Authorization": "Bearer operator-secret", "Content-Type": "application/octet-stream"},
    )
    assert response.status_code == 413
    assert response.json()["error_code"] == "request_too_large"


def test_streamed_body_is_replayed_to_endpoint():
    def small_stream():
        yield b'{"a":'
        yield b'1}'

    response = make_client().post(
        "/write",
        content=small_stream(),
        headers={"Authorization": "Bearer operator-secret", "Content-Type": "application/json"},
    )
    assert response.status_code == 200


def test_audit_logger_is_info_enabled():
    assert audit_logger.level == logging.INFO
    assert audit_logger.propagate is False
    assert audit_logger.handlers


def test_audit_record_is_emitted_for_valid_write(monkeypatch):
    records = []
    monkeypatch.setattr(audit_logger, "info", lambda message: records.append(message))
    response = make_client(audit_log_enabled=True).post(
        "/write",
        json={},
        headers={"Authorization": "Bearer operator-secret"},
    )
    assert response.status_code == 200
    assert any('"event": "http_write"' in record for record in records)


def test_private_reads_require_operator_token():
    settings = Settings(
        environment="production",
        allow_anonymous_writes=False,
        write_token="operator-secret",
        audit_log_enabled=False,
    )
    app = FastAPI()
    app.add_middleware(WriteAccessMiddleware, settings_provider=lambda: settings)

    @app.get("/api/v2/metrics")
    def public_summary():
        return {"ok": True}

    @app.get("/api/v2/runs/{task_id}")
    def private_trace(task_id: str):
        return {"task_id": task_id, "raw": "private"}

    with TestClient(app) as client:
        assert client.get("/api/v2/metrics").status_code == 200
        assert client.get("/api/v2/runs/abc").status_code == 401
        assert client.get("/api/v2/runs/abc", headers={"Authorization": "Bearer wrong"}).status_code == 403
        authorized = client.get("/api/v2/runs/abc", headers={"Authorization": "Bearer operator-secret"})
        assert authorized.status_code == 200


def test_cors_headers_cover_private_read_failures():
    settings = Settings(
        environment="production",
        allow_anonymous_writes=False,
        write_token="operator-secret",
        audit_log_enabled=False,
    )
    app = FastAPI()
    app.add_middleware(WriteAccessMiddleware, settings_provider=lambda: settings)
    app.add_middleware(CORSMiddleware, allow_origins=["https://demo.example"], allow_methods=["*"], allow_headers=["*"])

    @app.get("/api/v2/runs/{task_id}/trace")
    def private_trace(task_id: str):
        return []

    response = TestClient(app).get("/api/v2/runs/abc/trace", headers={"Origin": "https://demo.example"})
    assert response.status_code == 401
    assert response.headers["access-control-allow-origin"] == "https://demo.example"
