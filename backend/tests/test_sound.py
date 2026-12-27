"""Music under a voice, cleaned recordings and the loudness of the whole."""
from __future__ import annotations

import numpy as np
import pytest

from app import projects, sound, storage
from tests.test_clip_projects import OUT1, PROJECT, client, clip, colour, data, export, ffmpeg, media, pitch, project, save, sound as heard  # noqa: F401

# Speech for these tests: bursts of a tone with silence between them.
SPEECH = ["-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*300*t)*(between(t,2,4)+between(t,7,8))':s=48000:d=12"]
SILENT_PICTURE = ["-f", "lavfi", "-i", "color=c=red:s=320x240:r=30:d=12"]
X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k"]


def track(client, tmp_path, *source, name="m.wav") -> dict:
    ffmpeg(*source, tmp_path / name)
    r = client.post("/api/extra-audio", files={"file": (name, (tmp_path / name).read_bytes())})
    assert r.status_code == 200, r.text
    return {"id": r.json()["extra_audio_id"], "duration": r.json()["duration"], "name": name}


def tone(hz: int, seconds: float, volume=0.1) -> list[str]:
    return ["-f", "lavfi", "-i", f"aevalsrc={volume}*sin(2*PI*{hz}*t):s=48000:d={seconds}"]


def level(samples: np.ndarray, hz: float, at: float) -> float:
    """How strong a tone is around a moment, in dB."""
    part = samples[round((at - 0.05) * 48000):round((at + 0.05) * 48000)]
    t = np.arange(len(part)) / 48000
    return 20 * np.log10(abs((part * np.hanning(len(part)) * np.exp(-2j * np.pi * hz * t)).sum()) / np.hanning(len(part)).sum() * 2 + 1e-9)


def test_it_is_known_when_somebody_speaks(client, data):
    a = media(data, "a" * 16, *SILENT_PICTURE, *SPEECH, *X264)
    found = client.get(f"/api/sound/{a}").json()
    assert found["voice"] == [[pytest.approx(2, abs=0.04), pytest.approx(4, abs=0.04)], [pytest.approx(7, abs=0.04), pytest.approx(8, abs=0.04)]]
    assert -25 < found["loudness"] < -10
    silent = media(data, "b" * 16, *colour("red", tone=None))
    assert client.get(f"/api/sound/{silent}").json() == {"voice": [], "loudness": None}
    assert client.get(f"/api/sound/{'9' * 16}").status_code == 404


@pytest.mark.parametrize("ext,codec", [("m4a", ["-c:a", "aac", "-b:a", "256k"]), ("mp3", ["-b:a", "320k"]), ("wav", [])])
def test_pieces_join_without_a_seam(client, tmp_path, data, ext, codec):
    t = track(client, tmp_path, "-f", "lavfi", "-i", "aevalsrc='0.3*sin(2*PI*443*t)':s=48000:d=12", *codec, name=f"t.{ext}")
    pieces = [client.get(f"/api/sound/{t['id']}/{n}").content for n in range(4)]
    assert [len(p) for p in pieces[:2]] == [5 * 48000 * 4] * 2
    assert pieces[3] == b""
    whole = np.frombuffer(b"".join(pieces), np.int16).reshape(-1, 2)[:, 0] / 32768
    steps = np.abs(np.diff(whole, 2))
    for seam in (240000, 480000):
        assert steps[seam - 50:seam + 50].max() < steps[100000:100200].max() * 1.5 + 0.002


def test_music_comes_goes_and_steps_back(client, data, tmp_path):
    a = media(data, "a" * 16, *SILENT_PICTURE, *SPEECH, *X264)
    music = track(client, tmp_path, *tone(1000, 5))
    under = {**music, "role": "music", "loop": True, "start": {"clip": "a0", "at": 1}, "end": 11, "fade_in": 0.5, "fade_out": 1, "duck": 12, "volume": 0.5}
    out = {"id": OUT1, "clips": [clip(a, 0, 12)], "tracks": [under]}
    done = export(client, project([out]))
    assert done[OUT1]["state"] == "done", done
    s = heard(storage.output_path(OUT1), tmp_path)
    # ffmpeg shares one channel out to two at 0.707 each, and the editor plays the same samples.
    full = 20 * np.log10(0.05 * 0.7071)
    assert level(s, 1000, 0.5) < -80
    assert level(s, 1000, 1.25) == pytest.approx(full - 6, abs=1)
    assert level(s, 1000, 1.6) == pytest.approx(full, abs=0.6)
    # Down before the first word, up a while after the last.
    for at in (2.05, 3, 4.2, 7.5):
        assert level(s, 1000, at) == pytest.approx(full - 12, abs=0.7), at
    assert level(s, 1000, 5.9) == pytest.approx(full, abs=0.6)
    assert level(s, 1000, 10.5) == pytest.approx(full - 6, abs=1)
    assert level(s, 1000, 11.2) < -80
    # The voice is as loud as ever.
    assert level(s, 300, 3) == pytest.approx(20 * np.log10(0.3 * 0.7071), abs=0.5)


def test_the_whole_reaches_a_loudness(client, data, tmp_path):
    a = media(data, "a" * 16, *SILENT_PICTURE, "-f", "lavfi", "-i", "anoisesrc=r=48000:a=0.05:c=pink:seed=7:d=12,volume='1+8*lt(mod(t,3),0.02)':eval=frame", *X264)
    outputs = [{"id": OUT1, "clips": [clip(a, 0, 6)], "loudness": -14}, {"id": "2" * 16, "clips": [clip(a, 0, 6)]}]
    done = export(client, project(outputs))
    assert all(d["state"] == "done" for d in done.values()), done
    loud, peak = sound.measure(storage.output_path(OUT1))
    assert loud == pytest.approx(-14, abs=0.4)
    # AAC adds a little to sharp peaks.
    assert peak <= 0.3
    assert sound.measure(storage.output_path("2" * 16))[0] < -18


def test_a_voice_is_cleaned_and_stays_in_time(client, data, tmp_path):
    # Speech-like bursts at uneven times, with a hum under them.
    ffmpeg("-f", "lavfi", "-i", "anoisesrc=r=48000:a=0.2:seed=7:d=14,volume='gt(sin(t*7)+sin(t*11.3)+sin(t*3.1),0.4)':eval=frame",
           "-f", "lavfi", "-i", "aevalsrc=0.05*sin(2*PI*45*t):s=48000:d=14", "-filter_complex", "amix=inputs=2:normalize=0", tmp_path / "v.wav")
    r = client.post("/api/extra-audio", files={"file": ("v.wav", (tmp_path / "v.wav").read_bytes())}).json()
    made = client.post(f"/api/sound/{r['extra_audio_id']}/clean").json()
    assert made["extra_audio_id"] != r["extra_audio_id"]
    assert made["duration"] == pytest.approx(14, abs=0.01)
    assert client.post(f"/api/sound/{r['extra_audio_id']}/clean").json() == made
    file = storage.find_extra_audio(made["extra_audio_id"])
    assert sound.measure(file)[0] == pytest.approx(-16, abs=1)
    raw, clean = (np.frombuffer(sound.decode(p, 0, 14).tobytes(), np.int16).reshape(-1, 2)[:, 0].astype(float) for p in (tmp_path / "v.wav", file))
    def hum(x):
        # Against what is left of the speech, which is brought to another level.
        spectrum = np.abs(np.fft.rfft(x))
        return 20 * np.log10(spectrum[45 * 14 - 3:45 * 14 + 4].max() / np.sqrt(np.square(spectrum[14 * 300:14 * 3000]).mean()))

    assert hum(clean) < hum(raw) - 6
    n = 1 << 20
    lag = int(np.fft.irfft(np.fft.rfft(clean, n) * np.conj(np.fft.rfft(raw, n)), n).argmax())
    assert min(lag, n - lag) < 48, "less than a millisecond"


def test_the_recording_behind_a_cleaned_voice_is_kept(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red"))
    raw = track(client, tmp_path, *tone(300, 2))
    made = client.post(f"/api/sound/{raw['id']}/clean").json()["extra_audio_id"]
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1)]}], sources=[{"media_id": a, "linked_tracks": [{"id": made, "raw": raw["id"]}]}])
    assert save(client, body).status_code == 200
    assert {made, raw["id"]} <= projects.references()[1]


def test_one_file_is_heard_twice_and_what_is_muted_is_not(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red", seconds=6, tone=300))
    one, other = track(client, tmp_path, *tone(1000, 1)), track(client, tmp_path, *tone(2000, 6), name="n.wav")
    out = {"id": OUT1, "clips": [clip(a, 0, 6)], "source_muted": True, "tracks": [
        {**one, "start": 1}, {**one, "start": 4, "volume": 0.5}, {**other, "muted": True}]}
    assert export(client, project([out]))[OUT1]["state"] == "done"
    got = client.get(f"/api/projects/{PROJECT}").json()
    keys = [t["key"] for t in got.get("project", got)["outputs"][0]["tracks"]]
    # Projects from before have none, and get the same ones each time.
    assert keys[0] is None and keys[1] and keys[2] is None
    assert projects.Output.model_validate(out).tracks[1].key == keys[1]
    s = heard(storage.output_path(OUT1), tmp_path)
    full = 20 * np.log10(0.1 * 0.7071)
    for at, want in ((0.5, None), (1.5, full), (3, None), (4.5, full - 6), (5.5, None)):
        assert level(s, 1000, at) == pytest.approx(want, abs=0.7) if want else level(s, 1000, at) < -70, at
        assert level(s, 300, at) < -70 and level(s, 2000, at) < -70


def test_older_forms_do_not_lose_the_sound(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red"))
    music = track(client, tmp_path, *tone(500, 3))
    body = project([{"id": OUT1, "clips": [clip(a, 0, 2)], "tracks": [music]}], id=a)
    assert projects.to_state(projects.Project.model_validate(body)) is not None
    for change in ({"tracks": [{**music, "duck": 6}]}, {"tracks": [{**music, "start": 1}]}, {"loudness": -14},
                   {"source_muted": True}, {"tracks": [{**music, "muted": True}]}):
        new = {**body, "outputs": [{**body["outputs"][0], **change}]}
        assert projects.to_state(projects.Project.model_validate(new)) is None


def test_opus_is_read_by_its_own_library(tmp_path):
    # The decoder of ffmpeg itself makes bursts of what Chrome records from a microphone.
    from app.transcribe import _has_libopus, sound_input
    ffmpeg(*tone(300, 1), "-c:a", "libopus", tmp_path / "v.webm")
    ffmpeg(*tone(300, 1), tmp_path / "v.wav")
    assert _has_libopus()
    assert sound_input(tmp_path / "v.webm") == ["-c:a", "libopus", "-i", str(tmp_path / "v.webm")]
    assert sound_input(tmp_path / "v.wav") == ["-i", str(tmp_path / "v.wav")]


def test_a_browser_copy_that_was_not_finished_is_made_again(client, data, monkeypatch):
    from app import ingest
    made = []
    monkeypatch.setattr(ingest, "_ensure_preview", lambda *a: made.append(a[0]))
    monkeypatch.setattr(ingest, "_preview_asked", set())
    a = media(data, "a" * 16, *colour("red"))
    for _ in range(3):
        assert client.get(f"/api/video/{a}").status_code == 200
    assert made == [a]
