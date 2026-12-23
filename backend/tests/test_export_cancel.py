"""Cancelling an export: POST /api/export/{id}/cancel stops the running render,
the export call answers 409 and leaves no output file."""
from __future__ import annotations

import subprocess
import sys
import threading
from pathlib import Path

from app import export_jobs
from app.storage import output_path

from tests.test_export_dispatch import VIDEO_ID, _clear_seed, _seed_video, client  # noqa: F401


def _body() -> dict:
    return {
        "video_id": VIDEO_ID,
        "segments": [],
        "style": {"mode": "phrase"},
        "position": {"x_pct": 10.0, "y_pct": 80.0},
        "size": {"w_pct": 80.0, "h_pct": 15.0},
        "canvas": {"mode": "preset", "preset": "source", "crop_anchor": "center",
                   "custom": {"x_pct": 0, "y_pct": 0, "w_pct": 100, "h_pct": 100}},
        "watermark": False,
    }


def test_cancel_kills_the_running_render(client, monkeypatch):  # noqa: F811
    started = threading.Event()

    def slow_render(*, out, job, **_):
        # Stand-in for ffmpeg: a process that would run for a minute.
        Path(out).parent.mkdir(parents=True, exist_ok=True)
        Path(out).write_bytes(b"partial")
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        job.track(proc)
        started.set()
        proc.wait()
        job.raise_if_cancelled()

    monkeypatch.setattr("app.simple_export.run_stream_copy", slow_render)
    _clear_seed(VIDEO_ID)
    _seed_video(VIDEO_ID, 1280, 720)
    try:
        result: dict = {}
        worker = threading.Thread(target=lambda: result.update(r=client.post("/api/export", json=_body())))
        worker.start()
        assert started.wait(10)
        r = client.post(f"/api/export/{VIDEO_ID}/cancel")
        assert r.json() == {"ok": True, "cancelled": True}
        worker.join(10)
        assert not worker.is_alive()
        assert result["r"].status_code == 409
        assert not output_path(VIDEO_ID).exists()
        # Nothing is running any more.
        assert client.post(f"/api/export/{VIDEO_ID}/cancel").json()["cancelled"] is False
    finally:
        _clear_seed(VIDEO_ID)


def test_a_process_tracked_after_cancel_is_killed_at_once():
    job = export_jobs.ExportJob(VIDEO_ID)
    job.cancel()
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    job.track(proc)
    assert proc.wait(5) != 0


def test_cancel_of_a_waiting_export_answers_at_once_and_keeps_the_old_file(client, monkeypatch):  # noqa: F811
    release = threading.Event()
    blocker = export_jobs.ExportJob("someone-else").submit(lambda: release.wait(20))
    _clear_seed(VIDEO_ID)
    _seed_video(VIDEO_ID, 1280, 720)
    output_path(VIDEO_ID).parent.mkdir(parents=True, exist_ok=True)
    output_path(VIDEO_ID).write_bytes(b"earlier export")
    try:
        result: dict = {}
        worker = threading.Thread(target=lambda: result.update(r=client.post("/api/export", json=_body())))
        worker.start()
        for _ in range(100):
            if client.post(f"/api/export/{VIDEO_ID}/cancel").json()["cancelled"]:
                break
            threading.Event().wait(0.05)
        worker.join(5)
        assert not worker.is_alive()
        assert result["r"].status_code == 409
        assert output_path(VIDEO_ID).read_bytes() == b"earlier export"
    finally:
        release.set()
        blocker.result(5)
        _clear_seed(VIDEO_ID)


def test_cancel_stops_the_gif_conversion_and_keeps_the_old_gif(client, monkeypatch):  # noqa: F811
    from app.storage import gif_output_path

    converting = threading.Event()
    real_popen = subprocess.Popen

    def slow_ffmpeg(cmd, **kwargs):
        if str(cmd[-1]).endswith(".part.gif"):
            Path(cmd[-1]).write_bytes(b"partial")
            cmd = [sys.executable, "-c", "import time; time.sleep(60)"]
            converting.set()
        return real_popen(cmd, **kwargs)

    monkeypatch.setattr("app.simple_export.run_stream_copy", lambda *, out, **_: Path(out).write_bytes(b"mp4"))
    monkeypatch.setattr("app.routes_export.subprocess.Popen", slow_ffmpeg)
    _clear_seed(VIDEO_ID)
    _seed_video(VIDEO_ID, 1280, 720)
    gif = gif_output_path(VIDEO_ID)
    gif.parent.mkdir(parents=True, exist_ok=True)
    gif.write_bytes(b"earlier gif")
    try:
        result: dict = {}
        worker = threading.Thread(
            target=lambda: result.update(r=client.post("/api/export", json={**_body(), "format": "gif"})))
        worker.start()
        assert converting.wait(10)
        assert client.post(f"/api/export/{VIDEO_ID}/cancel").json()["cancelled"] is True
        worker.join(10)
        assert not worker.is_alive()
        assert result["r"].status_code == 409
        assert gif.read_bytes() == b"earlier gif"
        assert not list(gif.parent.glob("*.part.gif"))
    finally:
        gif.unlink(missing_ok=True)
        _clear_seed(VIDEO_ID)
