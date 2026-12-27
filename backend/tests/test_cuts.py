"""Where the shots of a video change."""
from __future__ import annotations

import json
import subprocess

import pytest
from fastapi.testclient import TestClient

from app import cuts, storage
from app.main import app

FILM = "c" * 16


@pytest.fixture
def film(tmp_path, monkeypatch) -> str:
    """At 24000/1001 frames a second: 48 frames of red, 40 of blue, and green up to second 70."""
    for name in ("UPLOADS_DIR", "OUTPUTS_DIR"):
        (tmp_path / name).mkdir()
        monkeypatch.setattr(storage, name, tmp_path / name)
    rate = "24000/1001"
    parts = [f"testsrc2=s=160x90:r={rate}:d=2.002", f"color=blue:s=160x90:r={rate}:d=1.668333", f"mandelbrot=s=160x90:r={rate},trim=duration=66"]
    args = [x for p in parts for x in ("-f", "lavfi", "-i", p)]
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args, "-filter_complex", "[0][1][2]concat=n=3", "-c:v", "libx264", "-preset", "ultrafast",
                    str(storage.UPLOADS_DIR / f"{FILM}.mp4")], check=True, capture_output=True)
    (storage.UPLOADS_DIR / f"{FILM}.json").write_text(json.dumps({"video_id": FILM, "duration": 69.67, "width": 160, "height": 90, "segments": []}))
    return FILM


def test_cuts_are_found_on_the_frame(film, monkeypatch) -> None:
    client = TestClient(app)
    r = client.get(f"/api/media/{film}/cuts", params={"to": 10})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["fps"] == [24000, 1001]
    assert [c["frame"] for c in body["cuts"]] == [48, 88]
    assert body["cuts"][0]["at"] == pytest.approx(48 * 1001 / 24000, abs=1e-4)
    assert all(0.2 <= c["score"] <= 1 for c in body["cuts"])
    # What was looked through once is remembered.
    monkeypatch.setattr(cuts, "_look", lambda *_: pytest.fail("looked again"))
    again = client.get(f"/api/media/{film}/cuts", params={"from": 3, "to": 10}).json()
    assert [c["frame"] for c in again["cuts"]] == [88]


def test_cuts_ask_for_a_sensible_range(film) -> None:
    client = TestClient(app)
    assert client.get(f"/api/media/{film}/cuts", params={"to": 1000}).status_code == 422
    assert client.get(f"/api/media/{film}/cuts", params={"threshold": 0.01}).status_code == 422
    assert client.get(f"/api/media/{'d' * 16}/cuts").status_code == 404
    assert client.get(f"/api/media/{film}/cuts", params={"from": 100, "to": 110}).json()["cuts"] == []
