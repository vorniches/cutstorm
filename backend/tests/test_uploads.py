"""Uploads in parts, small copies and frames for the timeline."""
from __future__ import annotations

import os
import time

import pytest
from fastapi.testclient import TestClient

from app import light, routes_uploads, storage
from app.main import app
from app.transcribe import probe


@pytest.fixture
def client(tmp_path, monkeypatch):
    for name in ("uploads", "outputs"):
        (tmp_path / name).mkdir()
        monkeypatch.setattr(storage, f"{name.upper()}_DIR", tmp_path / name)
    return TestClient(app)


def start(client, name, size) -> str:
    r = client.post("/api/uploads", json={"name": name, "size": size})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def test_an_upload_goes_on_where_it_stopped(client, sample_video):
    data = sample_video.read_bytes()
    uid = start(client, "my clip.mp4", len(data))
    assert client.put(f"/api/uploads/{uid}?offset=0", content=data[:5000]).json()["received"] == 5000
    r = client.put(f"/api/uploads/{uid}?offset=0", content=data[:5000])
    assert r.status_code == 409 and r.json()["detail"]["received"] == 5000
    assert client.get(f"/api/uploads/{uid}").json()["received"] == 5000
    done = client.put(f"/api/uploads/{uid}?offset=5000", content=data[5000:]).json()
    media = done["media_id"]
    assert media == storage.hash_file(sample_video)
    assert client.get(f"/api/uploads/{uid}").json()["media_id"] == media
    info = client.get(f"/api/media/{media}").json()
    assert info["name"] == "my clip.mp4" and info["duration"] == pytest.approx(5, abs=0.1)
    # It is material for projects, not a project of its own.
    assert client.get("/api/projects").json() == [] and client.get("/api/transcripts").json() == []


def test_bad_uploads_are_refused(client):
    assert client.post("/api/uploads", json={"name": "a.exe", "size": 5}).status_code == 415
    assert client.post("/api/uploads", json={"name": "a.mp4", "size": 10**16}).status_code == 507
    uid = start(client, "a.mp4", 4)
    assert client.put(f"/api/uploads/{uid}?offset=0", content=b"12345").status_code == 422
    uid = start(client, "a.mp4", 4)
    assert client.put(f"/api/uploads/{uid}?offset=0", content=b"1234").status_code == 422
    assert client.get(f"/api/uploads/{uid}").status_code == 404


def test_unfinished_uploads_go_after_a_day(client):
    uid = start(client, "a.mp4", 40)
    routes_uploads.sweep()
    assert client.get(f"/api/uploads/{uid}").status_code == 200
    for f in (storage.UPLOADS_DIR / "parts").iterdir():
        os.utime(f, (time.time() - 2 * 86400,) * 2)
    routes_uploads.sweep()
    assert not list((storage.UPLOADS_DIR / "parts").iterdir())


def test_small_copy_and_frames(client, sample_video):
    data = sample_video.read_bytes()
    uid = start(client, "a.mp4", len(data))
    media = client.put(f"/api/uploads/{uid}?offset=0", content=data).json()["media_id"]
    deadline = time.time() + 30
    while client.get(f"/api/media/{media}/light").status_code == 404 and time.time() < deadline:
        time.sleep(0.1)
    assert client.get(f"/api/media/{media}").json()["light"]
    copy = probe(light.light_path(media))
    assert (copy.width, copy.height) == (320, 240) and copy.has_audio
    r = client.get(f"/api/media/{media}/frames/0")
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    assert client.get(f"/api/media/{media}/frames/1").status_code == 404
