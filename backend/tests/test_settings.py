import time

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
        "export": {"format": "mp4", "gif_quality": "medium"}, "look": None, "pauses": {"threshold_sec": 0.4, "padding_sec": 0.08}, "watermark": True,
    }
    look = {"canvas": {"mode": "preset", "preset": "4:5"}, "captions": {"style": {"font_size": 99}}}
    client.put("/api/settings", json={"look": look})
    client.put("/api/settings", json={"export": {"format": "gif"}})
    now = client.get("/api/settings").json()
    assert now["export"]["format"] == "gif"
    assert now["look"]["captions"]["style"]["font_size"] == 99


def test_nonsense_is_refused_and_a_broken_file_is_no_obstacle(client, tmp_path):
    assert client.put("/api/settings", json={"export": {"format": "avi"}}).status_code == 422
    (tmp_path / "settings.json").write_text("{")
    assert client.get("/api/settings").json()["export"]["format"] == "mp4"


def test_only_the_switch_in_the_editor_changes_the_watermark(client, tmp_path):
    asked = {"on": False}
    assert client.put("/api/settings/watermark", json=asked).status_code == 403
    assert client.put("/api/settings", json={"watermark": False}).status_code == 403
    now = client.get("/api/settings").json()
    assert now["watermark"] is True
    assert client.put("/api/settings", json=now).status_code == 200  # sent back as it was read

    page = {"origin": "http://testserver"}
    assert client.put("/api/settings/watermark", json=asked, headers={"origin": "http://elsewhere.example"}).status_code == 403
    assert client.put("/api/settings/watermark", json=asked, headers=page).json()["watermark"] is False
    client.put("/api/settings", json={"export": {"format": "gif"}})
    assert client.get("/api/settings").json()["watermark"] is False
    (tmp_path / "settings.json").write_text("{")
    assert client.get("/api/settings").json()["watermark"] is True
    assert "/api/settings/watermark" not in client.get("/openapi.json").json()["paths"]


@pytest.mark.parametrize("on", [False, True])
def test_a_request_has_no_say_in_the_watermark(monkeypatch, watermark, on):
    from app import clips_export, routes_clips
    from app.projects import Clip, Output, Project, Source
    media_id, seen = "a" * 16, []
    # What agents and older projects send along is not kept.
    output = Output.model_validate({"id": "b" * 16, "watermark": not on, "clips": [
        Clip(id="1", media_id=media_id, in_sec=0, out_sec=1), Clip(id="2", media_id=media_id, in_sec=2, out_sec=3)]})
    project = Project(id="c" * 16, sources=[Source(media_id=media_id)], outputs=[output])
    assert "watermark" not in project.model_dump()["outputs"][0]
    monkeypatch.setattr(routes_clips, "_load", lambda _id: project)
    monkeypatch.setattr(clips_export, "render", lambda *a: seen.append(a[-1]) or a[3].write_bytes(b"x"))
    monkeypatch.setattr(routes_clips.ws, "push", lambda *a, **k: None)
    watermark(on)
    client = TestClient(app)
    assert client.post(f"/api/projects/{project.id}/exports", json={}).status_code == 200
    for _ in range(100):
        records = client.get(f"/api/exports?project_id={project.id}").json()
        if records[0]["state"] in ("done", "error"):
            break
        time.sleep(0.05)
    assert records[0]["state"] == "done" and records[0]["stale"] is False and seen == [on]
    watermark(not on)
    assert client.get(f"/api/exports?project_id={project.id}").json()[0]["stale"] is True
