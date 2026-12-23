"""HEVC uploads get an H.264 preview for the browser; the original stays for
export, and dropping the video removes the preview too."""
from __future__ import annotations

import subprocess
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import ingest
from app import main
from app.storage import UPLOADS_DIR, preview_path
from app.ingest import _ensure_preview, _video_codec

VIDEO_ID = "c1c2c3d4e5f60718"


def _encode(dst: Path, codec: str) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=15",
         "-c:v", codec, "-pix_fmt", "yuv420p", str(dst)],
        check=True, capture_output=True,
    )


def _has_encoder(name: str) -> bool:
    out = subprocess.run(["ffmpeg", "-hide_banner", "-encoders"], capture_output=True, text=True).stdout
    return f" {name} " in out


@pytest.fixture()
def source():
    path = UPLOADS_DIR / f"{VIDEO_ID}.mp4"
    yield path
    for p in (path, preview_path(VIDEO_ID)):
        p.unlink(missing_ok=True)


def _wait_for(path: Path, timeout: float = 30.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if path.exists() and VIDEO_ID not in ingest._preview_building:
            return True
        time.sleep(0.1)
    return False


@pytest.mark.skipif(not _has_encoder("libx265"), reason="ffmpeg has no libx265")
def test_hevc_upload_gets_h264_preview(source: Path) -> None:
    _encode(source, "libx265")
    _ensure_preview(VIDEO_ID, source)
    preview = preview_path(VIDEO_ID)
    assert _wait_for(preview)
    assert _video_codec(preview) == "h264"
    assert _video_codec(source) == "hevc"

    client = TestClient(main.app)
    assert client.get(f"/api/video/{VIDEO_ID}").content == preview.read_bytes()
    removed = client.delete(f"/api/transcripts/{VIDEO_ID}", params={"drop_video": True}).json()["removed"]
    assert "preview" in removed and not preview.exists()


def test_h264_upload_has_no_preview(source: Path) -> None:
    _encode(source, "libx264")
    _ensure_preview(VIDEO_ID, source)
    assert not preview_path(VIDEO_ID).exists()
    assert VIDEO_ID not in ingest._preview_building
