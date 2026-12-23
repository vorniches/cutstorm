"""When known text may stand in for a transcript, and when whisper has to listen after all."""
from __future__ import annotations

import io
import wave

import pytest
from fastapi.testclient import TestClient

from app import transcribe as T
from app.main import app
from app.models import Segment, Word


def _heard(text: str, start: float = 1.0, step: float = 0.05) -> list[tuple[str, float]]:
    return [(c, start + i * step) for i, c in enumerate(text)]


def _words(heard) -> list[Word]:
    return [Word(start=heard[0][1], end=heard[-1][1] + 0.02, text="all")]


TEXT = "thecopierstampedtheeightwherethesixhadbeen"


@pytest.mark.parametrize("said, ok", [
    (TEXT, True),
    (TEXT.replace("copier", "copyer").replace("eight", "eighth"), True),  # the model's spelling
    (TEXT.replace("theeight", ""), False),  # words left out
    (TEXT.replace("stamped", "stampedstampedthe"), False),  # a false start
    ("somethingelseentirelywassaidinthistake", False),
    ("", False),
])
def test_follows_text(said, ok):
    heard = _heard(said)
    words = _words(heard) if heard else [Word(start=0, end=1, text="all")]
    assert T._follows_text(TEXT, heard, words) is ok


def test_speech_outside_the_aligned_words_is_a_deviation():
    heard = _heard(TEXT)
    late = [Word(start=heard[3][1], end=heard[-1][1], text="all")]
    early = [Word(start=heard[0][1], end=heard[-4][1], text="all")]
    assert not T._follows_text(TEXT, heard, late)
    assert not T._follows_text(TEXT, heard, early)


def _upload(client) -> str:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(16000)
        w.writeframes(b"\0\0" * 16000)
    r = client.post("/api/extra-audio", files={"file": ("t.wav", buf.getvalue(), "audio/wav")})
    return r.json()["extra_audio_id"]


@pytest.mark.parametrize("known, whisper_runs", [
    (Segment(start=0, end=1, text="hi", words=[Word(start=0, end=1, text="hi")]), 0),
    (None, 1),
])
def test_endpoint_falls_back_to_whisper(monkeypatch, known, whisper_runs):
    calls = []
    monkeypatch.setattr("app.routes_transcribe.align_known_text", lambda *a: known)
    monkeypatch.setattr("app.routes_transcribe.transcribe_stream", lambda *a, **k: (calls.append(1), ([], "en"))[1])
    client = TestClient(app)
    r = client.post("/api/transcribe-extra", data={"extra_audio_id": _upload(client), "language": "en", "text": "hi"})
    assert r.status_code == 200
    assert len(calls) == whisper_runs
    assert [s["text"] for s in r.json()["segments"]] == (["hi"] if known else [])
