"""The server keeps answering while it takes in a large file."""
from __future__ import annotations

import io
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import ingest
from app.main import app


@pytest.mark.parametrize("url,field,name", [
    ("/api/transcribe", "file", "a.mp4"),
    ("/api/projects", "video", "a.mp4"),
    ("/api/extra-audio", "file", "a.wav"),
])
def test_answers_while_an_upload_is_hashed(monkeypatch, sample_video: Path, url, field, name):
    hashing, go = threading.Event(), threading.Event()
    real = ingest.hash_file

    def slow_hash(path):
        hashing.set()
        assert go.wait(10)
        return real(path)

    monkeypatch.setattr("app.ingest.hash_file", slow_hash)
    with TestClient(app) as client:
        result: dict = {}
        files = {field: (name, io.BytesIO(sample_video.read_bytes()), "application/octet-stream")}
        upload = threading.Thread(
            target=lambda: result.update(r=client.post(url, files=files, data={"generate_subs": "false"})))
        upload.start()
        try:
            assert hashing.wait(10)
            answer: dict = {}
            health = threading.Thread(target=lambda: answer.update(r=client.get("/health")))
            health.start()
            health.join(3)
            assert "r" in answer, "the server is blocked by the upload"
        finally:
            go.set()
            upload.join(20)
        assert result["r"].status_code == 200, result["r"].text


def test_a_project_video_over_the_size_limit_is_refused(monkeypatch, sample_video: Path):
    monkeypatch.setenv("MAX_UPLOAD_BYTES", "1000")
    with TestClient(app) as client:
        r = client.post("/api/projects", files={"video": ("a.mp4", io.BytesIO(sample_video.read_bytes()), "video/mp4")})
    assert r.status_code == 413
