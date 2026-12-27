"""Moves of the frame and of inserts, on the frames that are exported."""
from __future__ import annotations

import subprocess
from fractions import Fraction
from pathlib import Path

import numpy as np
import pytest

from app import projects, storage
from app.moving import table
from app.transcribe import probe
from tests.test_clip_projects import OUT1, PROJECT, client, clip, data, export, media, project, save  # noqa: F401
from tests.test_inserts import flat, insert, picture, result
from tests.test_live import near

# A white dot a third of the way across, on grey stripes.
DOT = ["-f", "lavfi", "-i", "color=c=gray:s=640x360:r=30:d=4,format=yuv420p,geq=lum='16+219*exp(-((X-213)^2+(Y-120)^2)/60)':cb=128:cr=128"]


def pictures(path: Path) -> np.ndarray:
    info = probe(path)
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(-1, info.height, info.width, 3)


def videos(client, *clips: list[dict]) -> list[np.ndarray]:
    """One output for each list of clips."""
    outputs = [{"id": f"{n:016x}", "canvas": {"preset": "source"}, "clips": c} for n, c in enumerate(clips, 1)]
    done = export(client, project(outputs))
    assert all(d["state"] == "done" for d in done.values()), done
    return [pictures(storage.output_path(o["id"])) for o in outputs]


def centre(frame: np.ndarray) -> tuple[float, float]:
    light = np.clip(frame[..., 1].astype(float) - 60, 0, None)
    ys, xs = np.mgrid[:light.shape[0], :light.shape[1]]
    return float((light * xs).sum() / light.sum()), float((light * ys).sum() / light.sum())


def move(at: float, duration, zoom: float, x=50.0, y=50.0, curve="linear") -> dict:
    return {"id": f"m{at}", "at": at, "duration": duration, "curve": curve, "frame": {"mode": "fill", "x": x, "y": y, "zoom": zoom}}


@pytest.mark.parametrize("values", [[3.0], [3.0, 3.0, 3.0], [0, 1, 4, 9, 16, 16, 16, 16, 15], [n / 7 for n in range(500)], [(n / 300) ** 3 * 900 for n in range(300)]])
def test_a_table_of_values_becomes_an_expression(values):
    said = table(values)
    code = said.replace("if(", "when(").replace("lt(", "less(")
    for n, v in enumerate(values):
        got = eval(code, {"when": lambda c, a, b: a if c else b, "less": lambda a, b: a < b, "on": n + 1})
        assert got == pytest.approx(v, abs=0.01)
    assert len(said) < 60 * len(values) + 20


def test_a_slow_push_does_not_shake(client, data):
    a = media(data, "a" * 16, *DOT)
    seen = pictures(result(client, {"id": OUT1, "clips": [{**clip(a, 0, 4), "moves": [move(0, "next", 1.1)]}]}))
    assert len(seen) == 120
    found = np.array([centre(f) for f in seen])
    zoom = 1 + 0.1 * np.arange(120) / 120
    want = np.stack([320 + (213.5 - 320) * zoom - 0.5, 180 + (120.5 - 180) * zoom - 0.5], axis=1)
    assert np.abs(found - want).max() < 0.15
    # It moves by the same small step every time.
    steps = np.diff(found, axis=0)
    assert np.abs(steps - steps.mean(axis=0)).max() < 0.2


def test_a_move_ends_in_the_picture_of_its_frame(client, data):
    a = media(data, "a" * 16, "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2")
    wide, close, seen = videos(
        client, [clip(a, 0, 2)], [{**clip(a, 0, 2), "frame": {"mode": "fill", "x": 20, "y": 80, "zoom": 1.6}}],
        [{**clip(a, 0, 2), "moves": [move(0.5, 0.5, 1.6, 20, 80, "smooth")]}])
    assert np.abs(seen[5].astype(int) - wide[5]).mean() < 2
    assert np.abs(seen[45].astype(int) - close[45]).mean() < 3
    # Nothing of the background gets in at the edges.
    for k, still in ((3, wide), (45, close)):
        for edge in (0, -1):
            assert np.abs(seen[k][:, edge].astype(int) - still[k][:, edge]).mean() < 15


def test_a_split_in_a_move_is_not_seen(client, data):
    a = media(data, "a" * 16, *DOT)
    moves = [move(0.5, 1.5, 2)]
    # Another volume, so that the two are not simply put together again.
    whole, cut = videos(client, [{**clip(a, 0, 3), "moves": moves}],
                        [{**clip(a, 0, 1.2), "moves": moves}, {**clip(a, 1.2, 3), "id": "p2", "volume": 0.5, "moves": moves}])
    assert len(cut) == len(whole) == 90
    assert max(np.abs(x.astype(int) - y).mean() for x, y in zip(whole, cut)) < 1.5


def test_bars_stay_in_the_background_colour(client, data):
    tall = media(data, "a" * 16, "-f", "lavfi", "-i", "color=c=white:s=180x320:r=30:d=1")
    fit = {"mode": "fit", "x": 50, "y": 50, "zoom": 1}
    out = {"id": OUT1, "canvas": {"preset": "16:9", "bg_color": "#0000ff"},
           "clips": [{**clip(tall, 0, 1), "frame": fit, "moves": [{**move(0, 1, 2), "frame": {**fit, "zoom": 2}}]}]}
    seen = pictures(result(client, out))
    assert near(seen[0][540, 100], (0, 0, 255), 12) and near(seen[0][540, 1800], (0, 0, 255), 12)
    assert near(seen[0][540, 960], (255, 255, 255), 6)
    width = [(f[540, :, 0] > 128).sum() for f in seen]
    assert width[0] == pytest.approx(607.5, abs=3) and width[15] == pytest.approx(911, abs=4)


def test_an_insert_flies_in_and_fades_out(client, data, tmp_path):
    a = media(data, "a" * 16, "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=3")
    card = picture(client, tmp_path, *flat("white:s=200x200"), name="w.png")["id"]
    seen = pictures(result(client, {"id": OUT1, "clips": [clip(a, 0, 3)], "inserts": [insert(
        card, ("a0", 1), ("a0", 2), size=0.5, backdrop=False, enter={"kind": "fly", "duration": 0.5, "side": "right"}, leave={"kind": "fade", "duration": 0.5})]}))
    left = [np.flatnonzero(f[180, :, 0] > 128) for f in seen]
    assert all(near(seen[n][180, 320], (0, 0, 255), 12) for n in (0, 14, 77))
    # At rest from its moment on, and until its end.
    assert all(near(seen[n][180, 320], (255, 255, 255), 6) and left[n][0] == pytest.approx(230, abs=1) for n in (30, 45, 59))
    assert 230 < left[24][0] < left[18][0] < left[15][0] < 640
    # Half gone in the middle of the fade. Around it nothing has changed, not even at its edge.
    assert near(seen[67][180, 320], (128, 128, 255), 14)
    assert near(seen[67][180, 226], (0, 0, 255), 12) and near(seen[45][180, 226], (0, 0, 255), 12)
    # No dark line between the card and what is behind it.
    assert seen[20][180, left[20][0] - 2:left[20][0] + 3].sum(axis=1).min() > 230


def test_a_video_insert_grows_and_its_sound_starts_with_it(client, data, tmp_path):
    a = media(data, "a" * 16, "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=2")
    film = media(data, "b" * 16, "-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=0.5")
    seen = pictures(result(client, {"id": OUT1, "clips": [clip(a, 0, 2)], "inserts": [insert(
        film, ("a0", 0.5), "next", size=0.5, push=1, enter={"kind": "zoom", "duration": 0.3})]}))
    assert len(seen) == 60
    # The file is over after half a second: its last frame stays, and still grows.
    width = [(f[180, :, 0] > 128).sum() for f in seen]
    assert width[59] == pytest.approx(640, abs=3) and width[15] < width[30] < width[45] < width[59]
    assert near(seen[59][180, 320], (255, 0, 0), 12)


def test_the_old_form_does_not_lose_the_moves(client, data):
    a = media(data, "a" * 16, *DOT)
    save(client, project([{"id": OUT1, "clips": [{**clip(a, 0, 2), "moves": [move(0, 1, 2)]}]}]))
    stored = projects.load(PROJECT)
    assert stored.outputs[0].clips[0].moves[0].frame.zoom == 2
    assert projects.to_state(stored) is None


def fitted(point: tuple[float, float], fit: dict) -> tuple[float, float]:
    """Where a pixel of a 640x360 picture goes."""
    return tuple(((v + 0.5) / size - 0.5) * fit["scale"] * size + (0.5 + fit[k]) * size - 0.5 for v, size, k in zip(point, (640, 360), "xy"))


@pytest.mark.parametrize("fit", [{"x": 0.1, "y": -0.05, "scale": 1.25}, {"x": -0.2, "y": 0.1, "scale": 0.8}, {"x": 0.13, "y": 0.07, "scale": 1}])
def test_a_recording_is_fitted_to_the_frame(client, data, fit):
    a = media(data, "a" * 16, *DOT)
    done = export(client, project([
        {"id": f"{1:016x}", "canvas": {"preset": "source"}, "clips": [clip(a, 0, 0.5)]},
        {"id": f"{2:016x}", "canvas": {"preset": "source"}, "clips": [{**clip(a, 0, 0.5), "moves": [move(0.1, 0.2, 1.5, 30, 40)]}]},
        # Its own fit goes before the one of the file.
        {"id": f"{3:016x}", "canvas": {"preset": "source"}, "clips": [{**clip(a, 0, 0.5), "fit": {"x": 0, "y": 0, "scale": 1}}]},
    ], sources=[{"media_id": a, "fit": fit}]))
    assert all(d["state"] == "done" for d in done.values()), done
    still, moving, own = (pictures(storage.output_path(f"{n:016x}")) for n in (1, 2, 3))
    x, y = fitted((213, 120), fit)
    assert centre(still[3]) == pytest.approx((x, y), abs=1)
    assert centre(moving[0]) == pytest.approx((x, y), abs=1)
    # The frame of the move lies over it.
    assert centre(moving[12]) == pytest.approx(((x + 0.5) * 1.5 - 0.3 * 320 - 0.5, (y + 0.5) * 1.5 - 0.4 * 180 - 0.5), abs=1.5)
    assert centre(own[3]) == pytest.approx((213, 120), abs=0.5)


def test_a_fit_is_no_project_of_the_old_kind(client, data):
    a = media(data, "a" * 16, *DOT)
    body = project([{"id": OUT1, "clips": [clip(a, 0, 1)]}], id=a, sources=[{"media_id": a, "fit": {"x": 0.1}}])
    assert projects.to_state(projects.Project.model_validate(body)) is None
    body["sources"][0].pop("fit")
    assert projects.to_state(projects.Project.model_validate(body)) is not None
