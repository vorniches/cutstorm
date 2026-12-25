"""Pictures, videos and sounds over the clips of a project."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np

from app import cleanup, live, projects, storage
from app.transcribe import probe
from tests.test_clip_projects import OUT1, PROJECT, client, clip, colour, data, export, ffmpeg, frames, media, pitch, project, save, sound  # noqa: F401
from tests.test_live import make, near, plain

RED, GREEN, BLUE, WHITE, BLACK = (255, 0, 0), (0, 128, 0), (0, 0, 255), (255, 255, 255), (0, 0, 0)


def insert(media_id: str, start: tuple, end, **more) -> dict:
    pin = lambda p: {"clip": p[0], "at": p[1]}  # noqa: E731
    return {"id": f"{media_id[0]}{start[1]}", "media_id": media_id, "start": pin(start), "end": pin(end) if isinstance(end, tuple) else end, **more}


def picture(client, tmp_path, *source, name="p.png") -> dict:
    ffmpeg(*source, "-frames:v", 1, tmp_path / name)
    r = client.post("/api/pictures", files={"file": (name, (tmp_path / name).read_bytes())})
    assert r.status_code == 200, r.text
    return r.json()


def flat(spec: str) -> list[str]:
    return ["-f", "lavfi", "-i", f"color=c={spec},format=rgba"]


def at(path: Path, n: int, x: float, y: float) -> np.ndarray:
    """One pixel of frame `n`, by its place in the frame."""
    info = probe(path)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-vf", f"select=eq(n\\,{n})", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(info.height, info.width, 3)[int(y * info.height), int(x * info.width)]


def result(client, out: dict, **more) -> Path:
    done = export(client, project([{"canvas": {"preset": "source"}, **out}], **more))[out["id"]]
    assert done["state"] == "done", done
    return storage.output_path(out["id"])


def test_pictures_are_stored_upright_and_not_too_large(client, tmp_path):
    clear = picture(client, tmp_path, *flat("red@0.5:s=101x51"), name="c.webp")
    assert (clear["width"], clear["height"], clear["duration"], clear["picture"], clear["has_audio"]) == (101, 51, 0, True, False)
    assert client.get(f"/api/video/{clear['id']}").headers["content-type"] == "image/png"
    big = picture(client, tmp_path, *flat("red:s=8192x1024"), "-pix_fmt", "yuvj420p", name="b.jpg")
    assert (big["width"], big["height"]) == (4096, 512)
    assert client.get(f"/api/video/{big['id']}").headers["content-type"] == "image/jpeg"
    # A phone held upright writes the picture lying down, with a note to turn it.
    plain_jpg = (tmp_path / "b.jpg").read_bytes()
    note = b"Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0"
    turned = plain_jpg[:2] + b"\xff\xe1" + (len(note) + 2).to_bytes(2, "big") + note + plain_jpg[2:]
    made = client.post("/api/pictures", files={"file": ("t.jpg", turned)}).json()
    assert (made["width"], made["height"]) == (512, 4096)
    assert client.post("/api/pictures", files={"file": ("t.png", b"no picture")}).status_code == 422
    assert not [f for f in storage.UPLOADS_DIR.iterdir() if f.name.startswith(".incoming")]


def test_an_insert_spans_a_cut_to_the_frame(client, data, tmp_path):
    a, b = media(data, "a" * 16, *colour("red")), media(data, "b" * 16, *colour("blue"))
    white = picture(client, tmp_path, *flat("white:s=320x240"))["id"]
    clips = [clip(a, 0, 1), clip(b, 0.5, 1.5)]
    seen = frames(result(client, {"id": OUT1, "clips": clips, "inserts": [insert(white, ("a0", 0.5), ("b0.5", 0.8))]}))
    assert len(seen) == 60
    names = ["red"] * 15 + ["white"] * 24 + ["blue"] * 21
    want = {"red": RED, "white": WHITE, "blue": BLUE}
    assert all(near(f, want[n], 12) for f, n in zip(seen, names)), seen


def test_next_joins_two_inserts_and_the_last_one_stays(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red"))
    white, green = (picture(client, tmp_path, *flat(f"{c}:s=320x240"))["id"] for c in ("white", "green"))
    # A split does not change what is pinned behind it.
    clips = [clip(a, 0, 0.6), clip(a, 0.6, 1)]
    seen = frames(result(client, {"id": OUT1, "clips": clips, "inserts": [
        insert(green, ("a0.6", 0.7), "next"), insert(white, ("a0", 0.2), "next")]}))
    want = [RED] * 6 + [WHITE] * 15 + [GREEN] * 9
    assert len(seen) == 30 and all(near(f, w, 12) for f, w in zip(seen, want)), seen


def test_where_an_insert_lies_and_what_shines_through(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("blue"))
    tall = picture(client, tmp_path, *flat("white:s=100x200"))["id"]
    glass = picture(client, tmp_path, *flat("red@0.5:s=320x240"), name="g.png")["id"]
    out = result(client, {"id": OUT1, "clips": [clip(a, 0, 1)], "inserts": [
        insert(tall, ("a0", 0), 0.2),
        insert(tall, ("a0", 0.2), 0.2, backdrop=False),
        insert(tall, ("a0", 0.4), 0.2, mode="fill"),
        insert(tall, ("a0", 0.6), 0.2, backdrop=False, size=0.5, x=100, y=0),
        insert(glass, ("a0", 0.8), 0.2, backdrop=False)]})
    assert near(at(out, 2, 0.5, 0.5), WHITE, 12) and near(at(out, 2, 0.05, 0.5), BLACK, 12)
    assert near(at(out, 8, 0.5, 0.5), WHITE, 12) and near(at(out, 8, 0.05, 0.5), BLUE, 12)
    assert near(at(out, 14, 0.05, 0.5), WHITE, 12)
    assert near(at(out, 20, 0.95, 0.1), WHITE, 12) and near(at(out, 20, 0.5, 0.1), BLUE, 12) and near(at(out, 20, 0.95, 0.9), BLUE, 12)
    assert near(at(out, 26, 0.5, 0.5), (128, 0, 128), 12)


def test_a_video_over_the_clips_with_its_sound(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red", tone=None))
    b = media(data, "b" * 16, "-f", "lavfi", "-i", "color=c=white:s=320x240:r=30:d=0.5", "-f", "lavfi", "-i", "color=c=green:s=320x240:r=30:d=0.5",
              "-f", "lavfi", "-i", "sine=frequency=880:duration=1:sample_rate=48000", "-filter_complex", "[0][1]concat[v]", "-map", "[v]", "-map", "2",
              "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac")
    # From 0.3 s on, and longer than the file is: its last frame stays.
    out = result(client, {"id": OUT1, "clips": [clip(a, 0, 2)], "inserts": [insert(b, ("a0", 0.5), 1, in_sec=0.3, volume=0.5)]})
    want = [RED] * 15 + [WHITE] * 6 + [GREEN] * 24 + [RED] * 15
    seen = frames(out)
    assert len(seen) == 60 and all(near(f, w, 12) for f, w in zip(seen, want)), seen
    heard = sound(out, tmp_path)
    assert np.abs(heard[: int(0.48 * 48000)]).max() < 0.01
    assert abs(pitch(heard[int(0.6 * 48000):int(1.1 * 48000)]) - 880) < 5
    assert np.abs(heard[int(1.3 * 48000):]).max() < 0.01


def test_effects_hit_the_moment_they_are_pinned_to(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red", tone=None))
    # A click 0.25 s after the start of the file.
    ffmpeg("-f", "lavfi", "-i", "aevalsrc='if(between(n,12000,12100),0.9,0)':s=48000:d=0.5", tmp_path / "click.wav")
    track = client.post("/api/extra-audio", files={"file": ("click.wav", (tmp_path / "click.wav").read_bytes())}).json()["extra_audio_id"]
    pin = lambda c, t: {"clip": c, "at": t}  # noqa: E731
    out = result(client, {"id": OUT1, "clips": [clip(a, 1, 2), clip(a, 0, 1)], "effects": [
        {"id": "x", "track_id": track, "at": pin("a1", 1.5), "lead": 0.25},
        {"id": "y", "track_id": track, "at": pin("a0", 0.2), "volume": 0.5},
        # Its beginning falls before the video, its moment was cut away.
        {"id": "z", "track_id": track, "at": pin("a1", 1.1), "lead": 0.25},
        {"id": "gone", "track_id": track, "at": pin("a0", 1.7)}]})
    loud = np.flatnonzero(np.abs(sound(out, tmp_path)) > 0.2) / 48000
    hits = loud[np.flatnonzero(np.diff(loud, prepend=-1) > 0.05)]
    assert np.allclose(hits, [0.1, 0.5, 1.45], atol=0.005), hits


def test_a_live_page_over_the_clips_is_exported_in_full_size(client, data):
    page = plain(draw="document.body.style.background = innerWidth < 1900 ? 'rgb(255, 0, 0)' : 'rgb(255, 255, 255)'")
    made = make(client, page)["id"]
    a = media(data, "a" * 16, *colour("blue"))
    assert live.unfinished(made)
    seen = frames(result(client, {"id": OUT1, "clips": [clip(a, 0, 0.2)], "inserts": [insert(made, ("a0", 0), "next", mode="fill")]}))
    assert all(near(f, WHITE, 12) for f in seen), seen


def test_files_over_the_clips_are_kept_and_go_with_the_project(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red"))
    white = picture(client, tmp_path, *flat("white:s=32x24"))["id"]
    ffmpeg("-f", "lavfi", "-i", "sine=duration=0.2", tmp_path / "s.wav")
    track = client.post("/api/extra-audio", files={"file": ("s.wav", (tmp_path / "s.wav").read_bytes())}).json()["extra_audio_id"]
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1)], "inserts": [insert(white, ("a0", 0), 1)],
                     "effects": [{"id": "e", "track_id": track, "at": {"clip": "a0", "at": 0}}]}])
    assert save(client, body).status_code == 200
    got = client.get(f"/api/projects/{PROJECT}").json()
    assert got["media"][white]["picture"] and got["project"]["outputs"][0]["inserts"][0]["end"] == 1
    old = 10 ** 9
    for f in storage.UPLOADS_DIR.iterdir():
        subprocess.run(["touch", "-t", "200109090146", str(f)], check=True)
        assert f.stat().st_mtime < old + 10 ** 6
    cleanup.sweep_orphans()
    assert storage.find_media_file(white) and storage.find_extra_audio(track)
    client.delete(f"/api/projects/{PROJECT}")
    assert not storage.find_media_file(white) and not storage.find_extra_audio(track)


def test_a_project_with_inserts_has_no_one_file_form(client, data):
    a = media(data, "a" * 16, *colour("red"))
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1)]}]) | {"id": a}
    assert projects.to_state(projects.Project.model_validate(body)) is not None
    body["outputs"][0]["inserts"] = [insert("f" * 16, ("a0", 0), "next")]
    assert projects.to_state(projects.Project.model_validate(json.loads(json.dumps(body)))) is None


def test_marks_for_the_editor_do_not_make_an_export_old(client, data, tmp_path):
    a = media(data, "a" * 16, *colour("red"))
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1)], "inserts": [insert(picture(client, tmp_path, *flat("blue:s=20x20"))["id"], ("a0", 0.2), ("a0", 0.6))]}])
    export(client, body)
    stale = lambda: client.get(f"/api/exports?project_id={body['id']}").json()[0]["stale"]
    i = body["outputs"][0]["inserts"][0]
    i["check"], i["start"]["was"], i["end"]["was"] = True, {"media_id": a, "at": 1}, {"media_id": a, "at": 2}
    body["outputs"][0]["clips"][0]["line"] = "Words."
    assert save(client, body, 1).status_code == 200
    assert not stale()
