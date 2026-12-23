from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import app
from app.security import request_allowed


@pytest.mark.parametrize("host,origin", [
    ("localhost:8000", None),
    ("127.0.0.1:8000", "http://127.0.0.1:8000"),
    ("[::1]:8000", None),
    ("localhost:8000", "http://localhost:5173"),  # the Vite dev server
    ("192.168.1.20:8000", "http://192.168.1.20:8000"),
])
def test_own_requests_pass(host, origin) -> None:
    assert request_allowed(host, origin)


@pytest.mark.parametrize("host,origin", [
    ("localhost:8000", "https://evil.example"),
    ("localhost:8000", "null"),
    ("localhost:8000", "http://localhost.evil.example"),
    ("evil.example:8000", "http://evil.example:8000"),
    ("192.168.1.20:8000", "http://192.168.1.21"),
    (None, None),
])
def test_foreign_requests_are_refused(host, origin) -> None:
    assert not request_allowed(host, origin)


def test_allowed_hosts_setting(monkeypatch) -> None:
    monkeypatch.setenv("ALLOWED_HOSTS", "cut.example.com, other.local")
    assert request_allowed("cut.example.com", "https://cut.example.com")


def test_server_applies_it() -> None:
    client = TestClient(app)
    evil = {"origin": "https://evil.example"}
    assert client.post("/api/storage/sweep-now", headers=evil).status_code == 403
    assert client.get("/health", headers={"host": "evil.example"}).status_code == 403
    assert client.get("/health").status_code == 200
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/progress/j", headers=evil):
            pass
