"""Takes: readings of a line found by their words, and sound from a separate microphone."""
from __future__ import annotations

import subprocess

import numpy as np
import pytest

from app import projects, storage, takes
from app.models import Word
from app.transcribe import probe

from .test_clip_projects import OUT1, clip, client, colour, data, export, ffmpeg, media, pitch, project, save, sound  # noqa: F401


def said(text: str, at: float = 0.0, step: float = 0.5) -> list[Word]:
    """Words `step` apart, each a little shorter than that."""
    return [Word(start=at + i * step, end=at + (i + 0.8) * step, text=w) for i, w in enumerate(text.split())]


LINE = "He noticed half a second. Nobody else would care about half a second."


def test_every_reading_in_a_recording_is_found():
    recording = [
        *said("Okay, is it on?", 0), *said("He noticed half a", 5),  # a false start
        *said(LINE, 10), *said("Once more.", 20), *said(LINE.lower(), 25), *said("And the next line is another one.", 40),
    ]
    found = takes.match(said(LINE), recording, [])
    assert [(round(f["in_sec"]), round(f["out_sec"])) for f in found] == [(10, 17), (25, 32)]
    assert all(f["score"] == 1 for f in found)


def test_a_reading_heard_a_little_differently_is_still_the_line():
    recording = said("Before. He noticed half-a-second, nobody else would, um, care about half the second. After.", 3)
    (found,) = takes.match(said(LINE), recording, [])
    assert found["in_sec"] == pytest.approx(3.5 - 0.05) and found["score"] > 0.7
    assert recording[-2].end < found["out_sec"] <= recording[-1].start


def test_a_last_word_heard_as_two_is_not_cut_off():
    line = said("The code comes with the release that Jia sends.")
    recording = said("Once again. The code comes with the release that's geo science and more. After that.", 2)
    (found,) = takes.match(line, recording, [])
    assert found["out_sec"] > next(w.end for w in recording if w.text == "more.")
    assert found["out_sec"] < next(w.start for w in recording if w.text == "After")


def test_other_words_are_no_reading():
    assert takes.match(said(LINE), said("Nobody else in the room would ever know what had happened there."), []) == []
    assert takes.match(said("Yes."), said("No. Yes. Maybe."), [])[0]["score"] == 1
    assert takes.match([], said("No."), []) == [] == takes.match(said("No."), [], [])


def test_a_moment_goes_to_the_same_word_though_it_is_said_twice():
    line = said(LINE)
    other = said("He noticed it, half a second. Nobody else would ever care about half a second.", 100, 0.4)
    first, second = line[2].start, line[10].start
    assert line[2].text == line[10].text == "half"
    (found,) = takes.match(line, other, [first, second, second + 0.2])
    want = [w.start for w in other if w.text == "half"]
    assert [m["at"] for m in found["moments"][:2]] == pytest.approx(want)
    assert found["moments"][2]["at"] == pytest.approx(want[1] + 0.16)  # as far into the word as it was
    assert all(m["sure"] for m in found["moments"])


def test_a_moment_whose_word_is_gone_lies_between_its_neighbours_and_says_so():
    line = said("The letter from Finland arrives on Monday morning at nine")
    other = said("The letter from Sweden arrives on Monday morning at nine", 10)
    (found,) = takes.match(line, other, [line[3].start, line[4].start])
    lost, kept = found["moments"]
    assert not lost["sure"] and other[2].end <= lost["at"] <= other[4].start
    assert kept == {"at": other[4].start, "sure": True}


def test_moments_in_pauses_and_outside_stay_in_order():
    line = said("one two three four five", 1, 1)
    other = said("one two three four five", 50, 2)
    (found,) = takes.match(line, other, [0.5, 1.9, 2.9, 5.95, 9])
    at = [m["at"] for m in found["moments"]]
    assert at == sorted(at) and found["in_sec"] <= at[0] and at[-1] <= found["out_sec"]


def test_matching_over_the_api(client):
    body = {"line": [w.model_dump() for w in said("one two three")], "recording": [w.model_dump() for w in said("one two three", 7)], "moments": [0.5]}
    (found,) = client.post("/api/match", json=body).json()
    assert found["moments"] == [{"at": 7.5, "sure": True}]


# ---------- projects ----------


def test_takes_are_kept_and_their_files_too(client, data):
    a, b = media(data, "a" * 16, *colour("red")), media(data, "b" * 16, *colour("blue"))
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1, takes=[{"media_id": b, "in_sec": 0.5, "out_sec": 2}])]}])
    assert save(client, body).status_code == 422  # the project does not have that file
    body["sources"].append({"media_id": b})
    assert save(client, body).status_code == 200
    assert client.get(f"/api/projects/{body['id']}").json()["project"]["outputs"][0]["clips"][0]["takes"][0]["media_id"] == b
    assert b in projects.references()[0]


def test_a_take_nobody_chose_does_not_make_an_export_old(client, data):
    a, b = media(data, "a" * 16, *colour("red")), media(data, "b" * 16, *colour("blue"))
    body = project([{"id": OUT1, "clips": [clip(a, 0, 0.5)]}], sources=[{"media_id": a}, {"media_id": b}])
    export(client, body)
    stale = lambda: client.get(f"/api/exports?project_id={body['id']}").json()[0]["stale"]
    body["outputs"][0]["clips"][0]["takes"] = [{"media_id": b, "in_sec": 0, "out_sec": 1}]
    save(client, body, 1)
    assert not stale()
    body["outputs"][0]["clips"][0].update(media_id=b, takes=[])
    save(client, body, 2)
    assert stale()


# ---------- a separate microphone ----------


def steps_of(*tones) -> list:
    """One second of each tone."""
    inputs = [x for t in tones for x in ("-f", "lavfi", "-i", f"sine=frequency={t}:duration=1:sample_rate=48000")]
    return [*inputs, "-filter_complex", "".join(f"[{i}]" for i in range(len(tones))) + f"concat=n={len(tones)}:v=0:a=1"]


@pytest.mark.parametrize("offset, start, heard", [
    (1.0, 0.0, [600, 900]),  # the microphone was switched on a second before the camera
    (-1.0, 0.0, [None, 300]),  # and a second after it
    (-1.0, 1.0, [300, 600]),
    (2.0, 1.0, [1200, None]),  # it ends first
])
def test_a_shifted_track_replaces_the_sound_of_the_camera(client, data, tmp_path, offset, start, heard):
    video = media(data, "a" * 16, *colour("red", seconds=3, tone=2000))
    voice = "e" * 16
    ffmpeg(*steps_of(300, 600, 900, 1200), data / "uploads" / f"extra_{voice}.wav")
    body = project([{"id": OUT1, "clips": [clip(video, start, start + 2)]}])
    body["sources"][0].update(linked_tracks=[{"id": voice, "offset": offset}], volume=0)
    done = export(client, body)[OUT1]
    assert done["state"] == "done", done
    s = sound(storage.output_path(OUT1), tmp_path)
    for i, tone in enumerate(heard):
        part = s[i * 48000 + 9600:(i + 1) * 48000 - 9600]
        if tone is None:
            assert np.abs(part).max() < 0.01
        else:
            assert pitch(part) == pytest.approx(tone, abs=5)


@pytest.fixture
def speech(tmp_path):
    """Something with the rhythm of speech: bursts of noise of uneven length."""
    rng = np.random.default_rng(1)
    parts = []
    for _ in range(60):
        parts += [rng.normal(0, rng.uniform(0.05, 0.25), int(48000 * rng.uniform(0.08, 0.5))), np.zeros(int(48000 * rng.uniform(0.03, 0.4)))]
    path = tmp_path / "speech.raw"
    (np.concatenate(parts).clip(-1, 1) * 32767).astype("<i2").tofile(path)
    return ["-f", "s16le", "-ar", "48000", "-ac", "1"], path


@pytest.mark.parametrize("camera, mic", [(0, 3.21), (4.4, 0)])
def test_a_microphone_is_put_in_time_by_its_sound(client, data, speech, camera, mic):
    raw, path = speech
    # The camera hears the room: quieter, duller, with an echo and noise.
    room = "highpass=300,lowpass=2500,aecho=0.8:0.6:45:0.4,volume=0.3"
    a = media(data, "a" * 16, "-f", "lavfi", "-i", "color=c=red:s=160x120:r=10:d=15", "-ss", camera, *raw, "-i", path,
              "-f", "lavfi", "-i", "anoisesrc=a=0.004:d=15", "-filter_complex", f"[1]{room}[r];[r][2]amix=normalize=0[s]", "-map", "0:v", "-map", "[s]", "-t", 15)
    ffmpeg("-ss", mic, *raw, "-i", path, data / "uploads" / f"extra_{'e' * 16}.wav")
    got = client.post(f"/api/media/{a}/microphone", json={"track": "e" * 16}).json()
    assert got["sure"] and got["offset"] == pytest.approx(camera - mic, abs=0.02)


def test_a_recording_made_in_a_browser_gets_its_length(client, data, tmp_path):
    """Those are written as they go: the file does not know its end."""
    live = tmp_path / "voice.webm"
    with live.open("wb") as f:
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=d=3", "-c:a", "libopus", "-f", "webm", "-live", "1", "-"], stdout=f, check=True)
    assert probe(live).duration == 0
    got = client.post("/api/extra-audio", files={"file": ("voice.webm", live.read_bytes())}).json()
    assert got["duration"] == pytest.approx(3, abs=0.05)
    again = client.post("/api/extra-audio", files={"file": ("voice.webm", live.read_bytes())}).json()
    assert again == got


def test_a_microphone_from_elsewhere_is_not_sure(client, data, speech):
    raw, path = speech
    a = media(data, "a" * 16, *colour("red", tone=440))
    silent = media(data, "b" * 16, *colour("red", tone=None))
    ffmpeg(*raw, "-i", path, data / "uploads" / f"extra_{'e' * 16}.wav")
    for m in (a, silent):
        assert client.post(f"/api/media/{m}/microphone", json={"track": "e" * 16}).json()["sure"] is False
    assert client.post(f"/api/media/{a}/microphone", json={"track": "f" * 16}).status_code == 404
