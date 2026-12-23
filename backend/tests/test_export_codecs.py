"""What ends up inside the exported mp4, and which page the overlay comes from."""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import renderer, storage
from app.main import app
from app.models import Position, Size, Style
from app.transcribe import probe


@pytest.fixture
def client(tmp_path, monkeypatch):
    for name in ("UPLOADS_DIR", "OUTPUTS_DIR"):
        (tmp_path / name).mkdir()
        monkeypatch.setattr(storage, name, tmp_path / name)
    return TestClient(app)


def _upload(client, path: Path) -> str:
    r = client.post("/api/transcribe", files={"file": (path.name, path.read_bytes())}, data={"generate_subs": "false"})
    assert r.status_code == 200, r.text
    return r.json()["video_id"]


def _export(client, video_id: str, segments: list[dict]):
    r = client.post("/api/export", json={
        "video_id": video_id, "segments": segments, "watermark": False,
        "style": Style().model_dump(), "position": Position().model_dump(), "size": Size().model_dump(),
    })
    assert r.status_code == 200, r.text
    return probe(storage.output_path(video_id))


@pytest.mark.parametrize("name,codecs", [
    ("clip.webm", ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-c:a", "libopus"]),
    ("clip.mov", ["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le"]),
])
def test_foreign_codecs_are_encoded_for_mp4(client, tmp_path, name, codecs) -> None:
    clip = tmp_path / name
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=15",
         "-f", "lavfi", "-i", "sine=duration=1", *codecs, "-shortest", str(clip)], check=True,
    )
    out = _export(client, _upload(client, clip), [])
    assert (out.video_codec, out.audio_codec) == ("h264", "aac")


def test_export_with_subtitles(client, sample_video, overlay_page) -> None:
    out = _export(client, _upload(client, sample_video), [{"start": 0.0, "end": 1.0, "text": "hello"}])
    assert (out.video_codec, out.audio_codec) == ("h264", "aac")
    assert abs(out.duration - 5.0) < 0.2


def test_overlay_page_is_on_the_servers_own_port(monkeypatch) -> None:
    monkeypatch.delenv("RENDER_URL", raising=False)
    assert renderer.render_page_url(("0.0.0.0", 8123)) == "http://127.0.0.1:8123/?render=1"
