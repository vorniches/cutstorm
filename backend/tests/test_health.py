from fastapi.testclient import TestClient

from app import tools
from app.main import app


def test_health() -> None:
    client = TestClient(app)
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["tools"]["ffmpeg"]
    assert set(body["tools"]) == {"ffmpeg", "yt_dlp", "javascript"}


def test_what_is_missing_is_none(monkeypatch) -> None:
    def gone(_name):
        raise tools.importlib.metadata.PackageNotFoundError
    tools.found.cache_clear()
    monkeypatch.setattr(tools.importlib.metadata, "version", gone)
    monkeypatch.setattr(tools, "javascript", lambda: None)
    try:
        found = TestClient(app).get("/health").json()["tools"]
    finally:
        tools.found.cache_clear()
    assert found["yt_dlp"] is None and found["javascript"] is None and found["ffmpeg"]
