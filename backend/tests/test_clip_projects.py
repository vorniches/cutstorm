"""Projects made of clips: saving, older projects, and real exports."""
from __future__ import annotations

import json
import subprocess
import time
import wave
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app import cleanup, projects, storage, ws
from app.main import app
from app.transcribe import probe

OUT1, OUT2, PROJECT = "1" * 16, "2" * 16, "c" * 16


@pytest.fixture
def data(tmp_path, monkeypatch):
    for name in ("uploads", "outputs"):
        (tmp_path / name).mkdir()
        monkeypatch.setattr(storage, f"{name.upper()}_DIR", tmp_path / name)
    monkeypatch.setattr(ws, "_loop", None)  # an earlier test may have closed the server it belongs to
    return tmp_path


@pytest.fixture
def client(data):
    return TestClient(app)


def ffmpeg(*args) -> None:
    subprocess.run(["ffmpeg", "-y", "-v", "error", *map(str, args)], check=True)


def media(data: Path, media_id: str, *inputs, segments=(), ext="mp4", **meta) -> str:
    path = data / "uploads" / f"{media_id}.{ext}"
    ffmpeg(*inputs, path)
    info = probe(path)
    storage.meta_path(media_id).write_text(json.dumps({
        "video_id": media_id, "duration": info.duration, "width": info.width, "height": info.height,
        "segments": list(segments), "status": "done", "media_only": True, "original_filename": f"{media_id[0]}.mp4", **meta,
    }))
    return media_id


def colour(name: str, seconds=2, size="320x240", rate=30, tone=440):
    x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]
    video = ["-f", "lavfi", "-i", f"color=c={name}:s={size}:r={rate}:d={seconds}"]
    if tone is None:
        return [*video, *x264]
    return [*video, "-f", "lavfi", "-i", f"sine=frequency={tone}:duration={seconds}:sample_rate=48000", *x264, "-c:a", "aac", "-shortest"]


def clip(media_id: str, a: float, b: float, **more) -> dict:
    return {"id": f"{media_id[0]}{a}", "media_id": media_id, "in_sec": a, "out_sec": b, **more}


def project(outputs: list[dict], **more) -> dict:
    used = dict.fromkeys(c["media_id"] for o in outputs for c in o["clips"])
    plain = {"watermark": False, "captions": {"enabled": False}, "canvas": {"preset": "9:16"}}
    return {"id": PROJECT, "name": "p", "sources": [{"media_id": m} for m in used],
            "outputs": [{**plain, **o} for o in outputs], **more}


def save(client, body: dict, base=0):
    return client.put(f"/api/projects/{body['id']}", json={"base_revision": base, "project": body})


def export(client, body: dict, **req) -> dict[str, dict]:
    assert save(client, body).status_code == 200
    r = client.post(f"/api/projects/{body['id']}/exports", json=req)
    assert r.status_code == 200, r.text
    deadline = time.time() + 90
    while time.time() < deadline:
        found = {e["id"]: e for e in client.get(f"/api/exports?project_id={body['id']}").json()}
        if all(e["state"] in ("done", "error", "cancelled") for e in found.values()):
            return found
        time.sleep(0.05)
    raise AssertionError(f"exports never ended: {found}")


def frames(path: Path) -> np.ndarray:
    """Every frame of the video, shrunk to one pixel."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", "scale=1:1:flags=area", "-f", "rawvideo",
                          "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, 3).astype(int)


def sound(path: Path, tmp: Path) -> np.ndarray:
    ffmpeg("-i", path, "-ac", "1", "-ar", "48000", tmp / "s.wav")
    with wave.open(str(tmp / "s.wav")) as w:
        return np.frombuffer(w.readframes(w.getnframes()), np.int16) / 32768


def pitch(samples: np.ndarray) -> float:
    spectrum = np.abs(np.fft.rfft(samples * np.hanning(len(samples))))
    return float(np.fft.rfftfreq(len(samples), 1 / 48000)[spectrum.argmax()])


@pytest.mark.parametrize("watermark", [False, True])
def test_colours_stay_as_they_are(client, data, watermark, overlay_page):
    tagged = ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p", "-colorspace", "bt709"]
    a = media(data, "a" * 16, "-f", "lavfi", "-i", "color=c=0xCC9980:s=1080x1920:r=30:d=1", *tagged, "-c:v", "libx264")
    out = {"id": OUT1, "clips": [clip(a, 0, 0.4), clip(a, 0.5, 1)], "watermark": watermark}
    assert export(client, project([out]))[OUT1]["state"] == "done"

    def planes(path):
        return np.frombuffer(subprocess.run(
            ["ffmpeg", "-v", "error", "-i", str(path), "-frames:v", "1", "-vf", "crop=2:2:100:100", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"],
            capture_output=True, check=True).stdout, np.uint8).astype(int)
    assert abs(planes(storage.output_path(OUT1)) - planes(storage.find_media_file(a))).max() <= 2  # the encoder's own rounding


def test_clips_of_different_files_become_one_video(client, data, tmp_path):
    red = media(data, "a" * 16, *colour("red", tone=440))
    blue = media(data, "b" * 16, *colour("blue", size="640x360", rate=60, tone=880))
    silent = media(data, "d" * 16, *colour("lime", size="200x200", tone=None))
    done = export(client, project([{"id": OUT1, "name": "Joined", "clips": [
        clip(red, 0.5, 1.5), clip(blue, 0, 0.5), clip(silent, 1, 1.5), clip(red, 0, 0.5)]}]))
    assert done[OUT1]["state"] == "done", done
    out = storage.output_path(OUT1)
    info = probe(out)
    assert (info.width, info.height, info.fps) == (1080, 1920, 60)
    got = frames(out)
    assert len(got) == 150
    strongest = [int(c.argmax()) for c in got]
    # red, blue, lime, red; the square and wide pictures may have bars, never another colour.
    assert strongest[:60] == [0] * 60 and strongest[60:90] == [2] * 30
    assert strongest[90:120] == [1] * 30 and strongest[120:] == [0] * 30
    s = sound(out, tmp_path)
    assert pitch(s[4800:43200]) == pytest.approx(440, abs=5)
    assert pitch(s[50400:69600]) == pytest.approx(880, abs=5)
    assert np.abs(s[76800:93000]).max() < 0.01
    assert pitch(s[98400:117600]) == pytest.approx(440, abs=5)


def test_linked_tracks_are_cut_with_the_picture(client, data, tmp_path):
    video = media(data, "a" * 16, *colour("red", seconds=3, tone=None))
    voice = "e" * 16
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=300:duration=1:sample_rate=48000", "-f", "lavfi", "-i",
           "sine=frequency=600:duration=1:sample_rate=48000", "-f", "lavfi", "-i", "sine=frequency=1200:duration=1:sample_rate=48000",
           "-filter_complex", "[0][1][2]concat=n=3:v=0:a=1", data / "uploads" / f"extra_{voice}.wav")
    body = project([{"id": OUT1, "clips": [clip(video, 0, 1), clip(video, 2, 3)]}])
    body["sources"][0]["linked_tracks"] = [{"id": voice, "volume": 1}]
    assert export(client, body)[OUT1]["state"] == "done"
    s = sound(storage.output_path(OUT1), tmp_path)
    assert pitch(s[9600:38400]) == pytest.approx(300, abs=5)
    assert pitch(s[57600:86400]) == pytest.approx(1200, abs=5)


def test_sixty_clips_keep_their_length(client, data):
    video = media(data, "a" * 16, *colour("red", seconds=8))
    clips = [clip(video, round(i * 0.13, 2), round(i * 0.13 + 0.11, 2)) for i in range(60)]
    assert export(client, project([{"id": OUT1, "clips": clips, "canvas": {"preset": "source"}}]))[OUT1]["state"] == "done"
    assert len(frames(storage.output_path(OUT1))) == 60 * 3


def test_each_output_has_its_file_and_a_zip_has_all(client, data):
    video = media(data, "a" * 16, *colour("red", seconds=4))
    body = project([{"id": OUT1, "name": "One: a/b", "clips": [clip(video, 0, 1)]}, {"id": OUT2, "name": "Two", "clips": [clip(video, 1, 3)]}])
    done = export(client, body)
    assert [done[o]["state"] for o in (OUT1, OUT2)] == ["done", "done"], done
    assert probe(storage.output_path(OUT1)).duration == pytest.approx(1, abs=0.1)
    assert probe(storage.output_path(OUT2)).duration == pytest.approx(2, abs=0.1)
    import io
    import zipfile
    z = zipfile.ZipFile(io.BytesIO(client.get(f"/api/projects/{PROJECT}/download").content))
    assert sorted(z.namelist()) == ["One a b.mp4", "Two.mp4"]
    assert not list(storage.OUTPUTS_DIR.glob(".zip-*"))
    cleanup.sweep_orphans()
    assert storage.output_path(OUT1).exists() and storage.find_media_file(video)


def test_captions_are_burned_in_after_a_cut(client, data, overlay_page):
    word = lambda a, b, t: {"start": a, "end": b, "text": t, "words": [{"start": a, "end": b, "text": t}]}
    video = media(data, "a" * 16, *colour("black", seconds=4), segments=[word(0, 1, "MMMM"), word(3, 4, "WWWW")])
    captions = {"enabled": True, "style": {"font_size": 200, "bold": True}, "position": {"x_pct": 10, "y_pct": 40}, "size": {"w_pct": 80, "h_pct": 20}}
    done = export(client, project([{"id": OUT1, "captions": captions, "clips": [clip(video, 1, 2), clip(video, 3, 4)]}]))
    assert done[OUT1]["state"] == "done", done
    light = frames(storage.output_path(OUT1)).mean(axis=1)
    assert len(light) == 60 and light[:29].max() < 3 and light[32:58].min() > 3


def test_upright_phone_video_is_not_cropped(client, data):
    # Stored lying down, with a note to turn it.
    path = data / "uploads" / "f.mp4"
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=1", "-c:v", "libx264", path)
    turned = data / "uploads" / f"{'a' * 16}.mp4"
    ffmpeg("-display_rotation", "90", "-i", path, "-c", "copy", turned)
    info = probe(turned)
    assert (info.width, info.height) == (360, 640)


def test_hdr_becomes_ordinary_colour(client, data):
    path = data / "uploads" / f"{'a' * 16}.mp4"
    ffmpeg("-f", "lavfi", "-i", "color=c=gray:s=320x240:r=30:d=1", "-c:v", "libx265", "-pix_fmt", "yuv420p10le",
           "-x265-params", "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:log-level=none",
           "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", path)
    info = probe(path)
    assert info.hdr
    storage.meta_path("a" * 16).write_text(json.dumps({"video_id": "a" * 16, "duration": 1, "width": 320, "height": 240, "segments": [], "media_only": True}))
    for clips in ([clip("a" * 16, 0, 1)], [clip("a" * 16, 0, 0.4), clip("a" * 16, 0.6, 1)]):
        body = project([{"id": OUT1, "canvas": {"preset": "source"}, "clips": clips}], )
        projects.project_path(PROJECT).unlink(missing_ok=True)
        assert export(client, body)[OUT1]["state"] == "done"
        assert not probe(storage.output_path(OUT1)).hdr


def test_the_second_device_to_save_is_refused(client, data):
    video = media(data, "a" * 16, *colour("red"))
    body = project([{"id": OUT1, "clips": [clip(video, 0, 1)]}])
    assert save(client, body).json()["revision"] == 1
    assert save(client, body).status_code == 409
    assert save(client, {**body, "name": "new"}, base=1).json()["revision"] == 2
    assert client.get(f"/api/projects/{PROJECT}").json()["project"]["name"] == "new"
    broken = json.loads(json.dumps(body))
    broken["outputs"][0]["clips"][0]["media_id"] = "9" * 16
    assert save(client, broken, base=2).status_code == 422


def test_a_waiting_export_is_cancelled_alone(client, data):
    video = media(data, "a" * 16, *colour("red", seconds=4))
    outputs = [{"id": f"{i:016x}", "clips": [clip(video, 0, 3), clip(video, 1, 2)]} for i in range(3)]
    assert save(client, project(outputs)).status_code == 200
    client.post(f"/api/projects/{PROJECT}/exports", json={})
    assert client.delete(f"/api/exports/{2:016x}").json()["cancelled"]
    deadline = time.time() + 60
    while time.time() < deadline:
        states = [e["state"] for e in client.get(f"/api/exports?project_id={PROJECT}").json()]
        if set(states) <= {"done", "cancelled", "error"}:
            break
        time.sleep(0.05)
    assert states == ["done", "done", "cancelled"]


def older_project(data: Path, trim=None, track_seconds=2.0) -> tuple[str, str]:
    vid, voice = "a" * 16, "e" * 16
    words = [{"start": 0.1, "end": 0.4, "text": "hi", "words": []}]
    ffmpeg("-f", "lavfi", "-i", f"sine=duration={track_seconds}", data / "uploads" / f"extra_{voice}.wav")
    media(data, vid, *colour("red"), media_only=False, project={
        "canvas": {"preset": "9:16"}, "audio": {"source_volume": 0, "extras": [{"id": voice, "volume": 0.5, "name": "voice", "duration": track_seconds}]},
        "trim_range": trim, "subtitle_track": voice, "extra_segments": {voice: words}, "watermark": False, "preset": "shorts",
    })
    return vid, voice


def test_an_older_project_opens_as_one_clip_and_still_answers_the_old_api(client, data):
    vid, voice = older_project(data)
    before = client.get(f"/api/transcripts/{vid}").json()["project"]
    got = client.get(f"/api/projects/{vid}").json()["project"]
    assert got["sources"][0]["linked_tracks"][0]["id"] == voice and got["sources"][0]["caption_track"] == voice
    assert not projects.project_path(vid).exists()  # reading converts nothing on disk

    assert save(client, got).status_code == 200
    after = client.get(f"/api/transcripts/{vid}").json()["project"]
    for key in ("audio", "subtitle_track", "extra_segments", "watermark", "canvas", "preset"):
        assert after[key] == before[key], key

    # The present editor still saves, and the new form sees it.
    after["trim_range"] = {"in_sec": 0, "out_sec": 1}
    assert client.put(f"/api/transcripts/{vid}", json={"project": after}).status_code == 200
    now = client.get(f"/api/projects/{vid}").json()["project"]
    assert now["outputs"][0]["clips"][0]["out_sec"] == 1 and now["revision"] == 2

    clips = now["outputs"][0]["clips"]
    now["outputs"][0]["clips"] = [{**clips[0], "out_sec": 0.4}, {**clips[0], "id": "x", "in_sec": 0.6}]
    assert save(client, now, base=2).status_code == 200
    r = client.get(f"/api/transcripts/{vid}")
    assert r.status_code == 409 and "/exports" in r.json()["detail"]
    assert client.put(f"/api/transcripts/{vid}", json={"project": after}).status_code == 409


def test_a_track_with_a_life_of_its_own_stays_under_the_output(client, data):
    vid, voice = older_project(data, trim={"in_sec": 0.5, "out_sec": 1.5})
    got = client.get(f"/api/projects/{vid}").json()["project"]
    assert got["sources"][0]["linked_tracks"] == [] and got["outputs"][0]["tracks"][0]["id"] == voice
    assert got["outputs"][0]["captions"]["track"] == voice


def test_deleting_a_project_keeps_what_others_use(client, data):
    vid, voice = older_project(data)
    assert save(client, project([{"id": OUT1, "clips": [clip(vid, 0, 1)]}])).status_code == 200
    assert client.delete(f"/api/projects/{vid}").status_code == 200
    assert storage.find_media_file(vid) and vid not in {p["id"] for p in client.get("/api/projects").json()}
    assert storage.find_extra_audio(voice) is None
    assert client.delete(f"/api/projects/{PROJECT}").status_code == 200
    assert storage.find_media_file(vid) is None and not storage.meta_path(vid).exists()


def test_pauses_become_separate_ranges(client, data):
    w = lambda a, b: {"start": a, "end": b, "text": "x"}
    video = media(data, "a" * 16, *colour("red", seconds=4), segments=[{"start": 0, "end": 4, "text": "x x x", "words": [w(0.5, 1), w(1.1, 1.5), w(3, 3.5)]}])
    keep = client.post(f"/api/media/{video}/speech", json={"in_sec": 0, "out_sec": 4}).json()["keep"]
    assert [[round(t, 2) for t in k] for k in keep] == [[0.42, 1.58], [2.92, 3.58]]


def test_a_save_repeated_after_a_lost_answer_is_one_save(client, data):
    video = media(data, "a" * 16, *colour("red"))
    body = {**project([{"id": OUT1, "clips": [clip(video, 0, 1)]}]), "save_id": "s1"}
    assert save(client, body).json()["revision"] == 1
    assert save(client, body).json()["revision"] == 1
    assert save(client, {**body, "save_id": "s2"}).status_code == 409


def test_a_project_can_be_read_changed_and_sent_back(client, data):
    video = media(data, "a" * 16, *colour("red"))
    save(client, {**project([{"id": OUT1, "clips": [clip(video, 0, 1)]}]), "save_id": "s1"})
    read = client.get(f"/api/projects/{PROJECT}").json()["project"]
    assert save(client, {**read, "name": "changed"}, base=read["revision"]).json()["revision"] == 2
    assert client.get(f"/api/projects/{PROJECT}").json()["project"]["name"] == "changed"


def test_an_export_knows_when_it_is_out_of_date(client, data):
    video = media(data, "a" * 16, *colour("red"))
    body = project([{"id": OUT1, "clips": [clip(video, 0, 1)]}])
    assert export(client, body)[OUT1]["stale"] is False
    body["outputs"][0]["name"] = "renamed"
    assert save(client, body, base=1).status_code == 200
    assert client.get(f"/api/exports?project_id={PROJECT}").json()[0]["stale"] is False
    body["outputs"][0]["clips"][0]["out_sec"] = 0.5
    assert save(client, body, base=2).status_code == 200
    assert client.get(f"/api/exports?project_id={PROJECT}").json()[0]["stale"] is True


def test_the_last_device_to_open_a_project_edits_it(client):
    phone, desk = {"device": "p", "name": "iPhone"}, {"device": "d", "name": "computer"}
    url = f"/api/projects/{PROJECT}/editor"
    assert client.post(url, json=phone).json() == {"before": None}
    assert client.post(url, json=phone).json() == {"before": None}
    assert client.post(url, json=desk).json() == {"before": "iPhone"}
    # The phone saying goodbye late does not take the project from the desktop.
    client.post(f"{url}/released", json=phone)
    assert client.post(url, json=phone).json() == {"before": "computer"}
    client.post(f"{url}/released", json=phone)
    assert client.post(url, json=desk).json() == {"before": None}


def test_media_tells_its_rate_and_loudness(client, data):
    loud = media(data, "a" * 16, *colour("red", rate=60))
    silent = media(data, "b" * 16, *colour("red", tone=None))
    info = client.get(f"/api/media/{loud}").json()
    assert info["fps"] == [60, 1] and info["has_audio"]
    assert -30 < client.get(f"/api/media/{loud}/loudness").json()["loudness"] < -10
    assert client.get(f"/api/media/{silent}/loudness").json()["loudness"] is None
