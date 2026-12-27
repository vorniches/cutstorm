"""Saying that nobody speaks, and listening to a part of a file again."""
from __future__ import annotations

import json
import shutil
import time

import pytest
from fastapi.testclient import TestClient

from app import ingest, storage
from app.main import app
from app.models import Segment, Word

ID = "e" * 16


def said(start: float, text: str) -> Segment:
    words = [Word(start=start + i * 0.5, end=start + i * 0.5 + 0.4, text=w) for i, w in enumerate(text.split())]
    return Segment(start=words[0].start, end=words[-1].end, text=text, words=words)


@pytest.fixture
def client(tmp_path, monkeypatch, sample_video):
    monkeypatch.setattr(storage, "UPLOADS_DIR", tmp_path)
    monkeypatch.setattr(ingest.ws, "push", lambda *_a, **_k: None)
    shutil.copy(sample_video, tmp_path / f"{ID}.mp4")
    meta(segments=[said(0.2, "one two three four five six").model_dump()], status="done", _cache_key="__no_subs__")
    with TestClient(app) as c:
        yield c


def meta(**more) -> None:
    (storage.UPLOADS_DIR / f"{ID}.json").write_text(json.dumps({"video_id": ID, "duration": 5.0, "width": 320, "height": 240, "segments": [], **more}))


def hears(monkeypatch, *segments: Segment) -> list[dict]:
    calls: list[dict] = []

    def stream(path, **how):
        calls.append({"seconds": ingest.probe(path).duration, **how})
        for i, s in enumerate(segments):
            if how.get("on_segment"):
                how["on_segment"](s, i, 50)
        return list(segments), "en"
    monkeypatch.setattr(ingest, "transcribe_stream", stream)
    return calls


def listen(client, **body) -> dict:
    r = client.post(f"/api/media/{ID}/transcribe", json=body)
    assert r.status_code == 200, r.text
    for _ in range(200):
        m = client.get(f"/api/media/{ID}").json()
        if m["status"] != "pending":
            return m
        time.sleep(0.05)
    raise AssertionError("never done")


def test_nobody_speaks(client, monkeypatch) -> None:
    hears(monkeypatch)
    m = listen(client)
    assert (m["status"], m["speech"], m["segments"]) == ("done", "none_found", [])
    hears(monkeypatch, said(1, "hello there"))
    assert listen(client)["speech"] == "found"


def test_not_listened_to_is_something_else(client) -> None:
    meta(status="done", _cache_key="__no_subs__")
    assert client.get(f"/api/media/{ID}").json()["speech"] is None
    # Recognised before it was written down.
    meta(status="done", _cache_key='{"language": "en", "model": null}')
    assert client.get(f"/api/media/{ID}").json()["speech"] == "none_found"


def test_a_part_replaces_only_its_own_words(client, monkeypatch) -> None:
    calls = hears(monkeypatch, said(0.1, "NEW WORDS"), said(9, "Thank you."))
    m = listen(client, from_sec=1.1, to_sec=2.1, filter_silence=False, language="en")
    assert calls[0]["seconds"] == pytest.approx(1.0, abs=0.02) and calls[0]["filter_silence"] is False
    # "three four" are gone. What was heard past the end of the part never was there.
    assert [s["text"] for s in m["segments"]] == ["one two", "NEW WORDS", "five six"]
    assert m["segments"][1]["words"][0]["start"] == pytest.approx(1.2)
    assert m["segments"][1]["end"] <= 2.1
    assert (m["status"], m["speech"]) == ("done", "found")


@pytest.mark.parametrize("body", [
    {"from_sec": 1}, {"from_sec": 2, "to_sec": 1}, {"filter_silence": False}, {"from_sec": 0, "to_sec": 61, "filter_silence": False}, {"from_sec": 50, "to_sec": 51},
])
def test_what_cannot_be_asked_for(client, body) -> None:
    assert client.post(f"/api/media/{ID}/transcribe", json=body).status_code == 422
    assert client.get(f"/api/media/{ID}").json()["status"] == "done"


def test_a_part_waits_for_the_whole(client, monkeypatch) -> None:
    class Running:
        def done(self): return False
    monkeypatch.setitem(ingest.transcribe_tasks, ID, (Running(), {"v": False}))
    assert client.post(f"/api/media/{ID}/transcribe", json={"from_sec": 1, "to_sec": 2}).status_code == 409
