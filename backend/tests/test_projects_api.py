"""POST /api/projects: one call creates a server-side project from a video,
extra audio tracks and a preset, with subtitles from the chosen track."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import storage, routes_projects
from app.main import app
from app.models import Segment, Word


@pytest.fixture
def fresh_uploads(tmp_path, monkeypatch):
    uploads = tmp_path / "uploads"
    outputs = tmp_path / "outputs"
    uploads.mkdir()
    outputs.mkdir()
    monkeypatch.setattr(storage, "UPLOADS_DIR", uploads)
    monkeypatch.setattr(storage, "OUTPUTS_DIR", outputs)
    return uploads


def _tone(path: Path, freq: int, seconds: float = 2.0) -> Path:
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency={freq}:duration={seconds}", str(path)],
        check=True,
    )
    return path


@pytest.fixture
def fake_whisper(monkeypatch):
    calls: list[Path] = []

    def fake(path, language=None, model_name=None, **_):
        calls.append(Path(path))
        words = [Word(start=0.2, end=0.5, text="Hello"), Word(start=0.6, end=0.9, text="world")]
        return [Segment(start=0.2, end=0.9, text="Hello world", words=words)], language or "en"

    monkeypatch.setattr(routes_projects, "transcribe_stream", fake)
    return calls


def _post(client, video: Path, tracks: list[Path], manifest: dict):
    files = [("video", (video.name, video.read_bytes(), "video/mp4"))]
    files += [("tracks", (t.name, t.read_bytes(), "audio/wav")) for t in tracks]
    return client.post("/api/projects", files=files, data={"manifest": json.dumps(manifest)})


def test_project_from_video_and_tracks_with_voice_subtitles(fresh_uploads, sample_video, tmp_path, fake_whisper) -> None:
    voice = _tone(tmp_path / "voice.wav", 300)
    fx = _tone(tmp_path / "fx.wav", 600)
    client = TestClient(app)
    r = _post(client, sample_video, [voice, fx], {
        "name": "moxie", "preset": "shorts", "language": "en", "subtitles": "voice",
        "tracks": [{"role": "voice", "volume": 1.0}, {"role": "fx", "volume": 0.8}],
    })
    assert r.status_code == 200, r.text
    body = r.json()
    vid = body["video_id"]
    assert body["url"] == f"/?project={vid}"
    voice_id = body["tracks"][0]["id"]
    assert body["subtitle_track"] == voice_id
    assert body["segments"] == 1 and body["words"] == 2
    # Whisper ran on the voice track, not on the video.
    assert fake_whisper[0].name.startswith(f"extra_{voice_id}")

    project = client.get(f"/api/transcripts/{vid}").json()["project"]
    assert project["subtitle_track"] == voice_id
    assert project["extra_segments"][voice_id][0]["text"] == "Hello world"
    assert [e["id"] for e in project["audio"]["extras"]] == [t["id"] for t in body["tracks"]]
    assert project["audio"]["extras"][1]["volume"] == 0.8
    assert project["audio"]["extras"][0]["name"].startswith("voice")
    assert project["canvas"]["preset"] == "9:16"
    assert project["style"]["mode"] == "karaoke"
    assert project["watermark"] is False
    assert project["preset"] == "shorts"


def test_project_rejects_mismatched_manifest_and_unknown_preset(fresh_uploads, sample_video, tmp_path, fake_whisper) -> None:
    voice = _tone(tmp_path / "voice.wav", 300)
    client = TestClient(app)
    r = _post(client, sample_video, [voice], {"tracks": [{"role": "voice"}, {"role": "fx"}]})
    assert r.status_code == 422
    r = _post(client, sample_video, [voice], {"preset": "nope", "tracks": [{"role": "voice"}]})
    assert r.status_code == 422
    r = _post(client, sample_video, [voice], {"subtitles": "music", "tracks": [{"role": "voice"}]})
    assert r.status_code == 422
    assert fake_whisper == []


def test_project_without_subtitles_skips_whisper(fresh_uploads, sample_video, fake_whisper) -> None:
    client = TestClient(app)
    r = _post(client, sample_video, [], {"subtitles": None})
    assert r.status_code == 200, r.text
    assert r.json()["segments"] == 0
    assert fake_whisper == []


def test_project_with_ready_subtitles_skips_whisper(fresh_uploads, sample_video, tmp_path, fake_whisper) -> None:
    voice = _tone(tmp_path / "voice.wav", 300)
    client = TestClient(app)
    seg = {"start": 0.1, "end": 1.2, "text": "Cellebrite, an Israeli", "words": [
        {"start": 0.1, "end": 0.6, "text": "Cellebrite,"}, {"start": 0.7, "end": 0.8, "text": "an"}, {"start": 0.85, "end": 1.2, "text": "Israeli"}]}
    r = _post(client, sample_video, [voice], {"preset": "shorts", "language": "en", "subtitles": "voice", "tracks": [{"role": "voice"}], "segments": [seg]})
    assert r.status_code == 200, r.text
    assert fake_whisper == []
    body = r.json()
    assert body["segments"] == 1 and body["words"] == 3
    project = client.get(f"/api/transcripts/{body['video_id']}").json()["project"]
    assert project["extra_segments"][body["subtitle_track"]][0]["text"] == "Cellebrite, an Israeli"
    assert project["style"]["font_family"] == "Anton"


def test_presets_endpoint_lists_shorts() -> None:
    client = TestClient(app)
    presets = client.get("/api/presets").json()
    assert presets["shorts"]["canvas"]["preset"] == "9:16"
    assert presets["shorts"]["watermark"] is False


def test_align_one_keeps_words_of_every_sentence(monkeypatch) -> None:
    """WhisperX returns one aligned segment per sentence; all their words count."""
    import sys, types
    from app import transcribe as tr

    fake = types.SimpleNamespace(align=lambda segs, *a, **k: {"segments": [
        {"start": 0.1, "end": 1.0, "text": "Moxie publishes.", "words": [
            {"word": "Moxie", "start": 0.1, "end": 0.4}, {"word": "publishes.", "start": 0.5, "end": 1.0}]},
        {"start": 1.2, "end": 2.0, "text": "Cellebrite patches.", "words": [
            {"word": "Cellebrite", "start": 1.2, "end": 1.6}, {"word": "patches.", "start": 1.7, "end": 2.0}]},
    ]})
    monkeypatch.setitem(sys.modules, "whisperx", fake)
    words = tr._align_one({"start": 0.0, "end": 2.1, "text": "Moxie publishes. Cellebrite patches."}, None, None, {}, "cpu")
    assert [w.text for w in words] == ["Moxie", "publishes.", "Cellebrite", "patches."]
    assert words[2].start == 1.2


def test_spoken_forms_spell_numbers_out() -> None:
    from app import transcribe as tr

    assert tr._spoken_forms("dividing", "en") == ["dividing"]
    assert tr._spoken_forms("4,195,835", "en") == [
        "four", "million", "one", "hundred", "and", "ninety-five", "thousand", "eight", "hundred", "and", "thirty-five"]
    assert tr._spoken_forms("1.33382.", "en") == ["one", "point", "three", "three", "three", "eight", "two"]
    assert tr._spoken_forms("1994,", "en") == ["nineteen", "ninety-four"]
    assert tr._spoken_forms("24th", "en") == ["twenty-fourth"]
    assert tr._spoken_forms("4,195,835", "ja") == ["4,195,835"]
    assert tr._spoken_forms("4,195,835", "xx") == ["4,195,835"]


def test_align_one_gives_numbers_their_spoken_span(monkeypatch) -> None:
    """A number is aligned as its words and comes back as one token spanning them."""
    import sys, types
    from app import transcribe as tr

    seen = []

    def align(segs, *a, **k):
        seen.append(segs[0]["text"])
        words = segs[0]["text"].split(" ")
        return {"segments": [{"start": 0.0, "end": len(words), "text": segs[0]["text"],
                              "words": [{"word": w, "start": i, "end": i + 1.0} for i, w in enumerate(words)]}]}

    monkeypatch.setitem(sys.modules, "whisperx", types.SimpleNamespace(align=align))
    words = tr._align_one({"start": 0.0, "end": 9.0, "text": "is 27,000 years."}, None, None, {"language": "en"}, "cpu")
    assert seen == ["is twenty-seven thousand years."]
    assert [(w.text, w.start, w.end) for w in words] == [("is", 0, 1), ("27,000", 1, 3), ("years.", 3, 4)]
