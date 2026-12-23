"""Nothing the user did to a project may be lost to a transcription or a new upload."""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import ingest, storage
from app.main import app
from app.models import Segment

STYLE = {"font_family": "Inter", "font_size": 72}


@pytest.fixture
def client(tmp_path, monkeypatch):
    for name in ("UPLOADS_DIR", "OUTPUTS_DIR"):
        (tmp_path / name).mkdir()
        monkeypatch.setattr(storage, name, tmp_path / name)
    monkeypatch.setattr("app.main._get_fw_model", lambda name: None)
    with TestClient(app) as c:  # one event loop for all requests, so background tasks go on
        yield c


class Whisper:
    """A transcription that emits its segments when told to."""

    def __init__(self) -> None:
        self.runs: list[dict] = []

    def __call__(self, media, on_segment=None, cancel_check=None, **_):
        run = {"go": threading.Event(), "half": threading.Event(), "cancelled": cancel_check}
        self.runs.append(run)
        segments = [Segment(start=i, end=i + 1, text=f"heard {i}") for i in range(2)]
        on_segment(segments[0], 0, 50)
        run["half"].set()
        assert run["go"].wait(10)
        on_segment(segments[1], 1, 99)  # whisper only notices a cancel between segments
        if cancel_check():
            return segments[:1], "en"
        return segments, "en"


@pytest.fixture
def whisper(monkeypatch):
    fake = Whisper()
    monkeypatch.setattr(ingest, "transcribe_stream", fake)
    yield fake
    for run in fake.runs:
        run["go"].set()


def _wait(check, timeout: float = 10.0) -> None:
    end = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < end, "timed out"
        time.sleep(0.01)


def _upload(client, video: Path, model: str = "tiny", subs: bool = True) -> dict:
    r = client.post(
        "/api/transcribe", files={"file": (video.name, video.read_bytes())},
        data={"model": model, "generate_subs": str(subs).lower()},
    )
    assert r.status_code == 200, r.text
    return r.json()


def _get(client, vid: str) -> dict:
    return client.get(f"/api/transcripts/{vid}").json()


def _other(video: Path, tmp_path: Path) -> Path:
    copy = tmp_path / "other.mp4"
    copy.write_bytes(video.read_bytes() + b"\0" * 8)  # another hash, still readable
    return copy


def _start(client, whisper, video: Path, **kw) -> tuple[str, dict]:
    n = len(whisper.runs)
    vid = _upload(client, video, **kw)["video_id"]
    _wait(lambda: len(whisper.runs) > n and whisper.runs[n]["half"].is_set())
    return vid, whisper.runs[n]


def _finish(client, vid: str, run: dict) -> dict:
    run["go"].set()
    _wait(lambda: _get(client, vid)["status"] == "done")
    return _get(client, vid)


def test_edits_made_while_transcribing_stay(client, whisper, sample_video) -> None:
    vid, run = _start(client, whisper, sample_video)
    client.put(f"/api/transcripts/{vid}", json={
        "segments": [{"start": 0, "end": 1, "text": "corrected"}], "project": {"style": STYLE},
    })
    done = _finish(client, vid, run)
    assert [s["text"] for s in done["segments"]] == ["corrected", "heard 1"]
    assert done["project"]["style"]["font_size"] == 72
    assert done["language"] == "en"


def test_uploading_the_video_again_keeps_the_project(client, whisper, sample_video) -> None:
    vid, run = _start(client, whisper, sample_video)
    _finish(client, vid, run)
    client.put(f"/api/transcripts/{vid}", json={
        "segments": [{"start": 0, "end": 1, "text": "mine"}], "project": {"style": STYLE},
    })

    again = _upload(client, sample_video, subs=False)
    assert again["status"] == "done"
    for state in (again, _get(client, vid)):
        assert [s["text"] for s in state["segments"]] == ["mine"]
        assert state["project"]["style"]["font_size"] == 72

    # Another model means new words, but the look of the project stays.
    _, run = _start(client, whisper, sample_video, model="small")
    done = _finish(client, vid, run)
    assert [s["text"] for s in done["segments"]] == ["heard 0", "heard 1"]
    assert done["project"]["style"]["font_size"] == 72


def test_project_from_the_api_leaves_the_editors_transcription_alone(client, whisper, sample_video, tmp_path) -> None:
    vid, run = _start(client, whisper, sample_video)
    other = _other(sample_video, tmp_path)
    r = client.post("/api/projects", files={"video": (other.name, other.read_bytes())},
                    data={"manifest": json.dumps({"subtitles": None})})
    assert r.status_code == 200, r.text
    assert not run["cancelled"]()
    assert len(_finish(client, vid, run)["segments"]) == 2


def test_uploading_another_video_still_cancels(client, whisper, sample_video, tmp_path) -> None:
    vid, run = _start(client, whisper, sample_video)
    _upload(client, _other(sample_video, tmp_path), subs=False)
    assert run["cancelled"]()
    run["go"].set()
    _wait(lambda: _get(client, vid)["status"] == "cancelled")


def test_restarted_transcription_can_be_cancelled(client, whisper, sample_video) -> None:
    vid, first = _start(client, whisper, sample_video)
    _, second = _start(client, whisper, sample_video, model="small")
    first["go"].set()
    time.sleep(0.2)
    state = _get(client, vid)
    assert state["status"] == "pending"
    assert [s["text"] for s in state["segments"]] == ["heard 0"]
    assert client.post(f"/api/transcribe/{vid}/cancel").json()["cancelled"] is True
    assert second["cancelled"]()


def test_deleted_project_does_not_come_back(client, whisper, sample_video) -> None:
    vid, run = _start(client, whisper, sample_video)
    client.delete(f"/api/transcripts/{vid}")
    run["go"].set()
    time.sleep(0.2)
    assert client.get(f"/api/transcripts/{vid}").status_code == 404


@pytest.mark.parametrize("url,field", [("/api/transcribe", "file"), ("/api/projects", "video"), ("/api/extra-audio", "file")])
def test_damaged_file_is_refused_and_not_kept(client, url, field) -> None:
    name = "broken.mp3" if "extra" in url else "broken.mp4"
    r = client.post(url, files={field: (name, b"not a media file" * 100)})
    assert r.status_code == 422
    assert "damaged" in r.json()["detail"]
    assert [p.name for p in storage.UPLOADS_DIR.iterdir()] == []


def test_parallel_saves_do_not_lose_each_other(client, sample_video) -> None:
    vid = _upload(client, sample_video, subs=False)["video_id"]
    threads = [threading.Thread(target=storage.update_meta, args=(vid, {f"k{i}": i})) for i in range(40)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    saved = json.loads(storage.meta_path(vid).read_text())
    assert all(saved[f"k{i}"] == i for i in range(40))
