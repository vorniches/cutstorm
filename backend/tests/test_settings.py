import pytest
from fastapi.testclient import TestClient

from app import storage
from app.main import app


@pytest.fixture
def client(tmp_path, monkeypatch):
    (tmp_path / "uploads").mkdir()
    monkeypatch.setattr(storage, "UPLOADS_DIR", tmp_path / "uploads")
    return TestClient(app)


def test_parts_change_on_their_own_and_last(client):
    assert client.get("/api/settings").json() == {
        "export": {"format": "mp4", "gif_quality": "medium"}, "look": None, "pauses": {"threshold_sec": 0.4, "padding_sec": 0.08},
    }
    look = {"canvas": {"mode": "preset", "preset": "4:5"}, "captions": {"style": {"font_size": 99}}, "watermark": False}
    client.put("/api/settings", json={"look": look})
    client.put("/api/settings", json={"export": {"format": "gif"}})
    now = client.get("/api/settings").json()
    assert now["export"]["format"] == "gif"
    assert now["look"]["watermark"] is False
    assert now["look"]["captions"]["style"]["font_size"] == 99


def test_nonsense_is_refused_and_a_broken_file_is_no_obstacle(client, tmp_path):
    assert client.put("/api/settings", json={"export": {"format": "avi"}}).status_code == 422
    (tmp_path / "settings.json").write_text("{")
    assert client.get("/api/settings").json()["export"]["format"] == "mp4"
