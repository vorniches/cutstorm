"""Every export of a clip has the same frames, whichever way it is rendered."""
from __future__ import annotations

import subprocess
from fractions import Fraction
from pathlib import Path

import numpy as np
import pytest

from app import clips_export, export_jobs, frames, renderer, simple_export
from app.models import Canvas, Position, Segment, Size, Style
from app.projects import Clip, Output, Project, Source
from app.transcribe import probe

RATES = [Fraction(24000, 1001), Fraction(25), Fraction(30)]
A = "a" * 16


def numbered(path: Path, rate: Fraction, *more: str, count: int = 90) -> Path:
    """Frame n shows n in eight stripes, one for each bit. A tone sounds from frame 20 to frame 60."""
    begin, end = float(20 / rate), float(60 / rate)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error",
         "-f", "lavfi", "-i", f"color=black:s=64x64:r={rate}:d={float(count / rate):.6f},format=yuv420p,geq=lum='16+219*mod(floor(N/pow(2,floor(X/8))),2)':cb=128:cr=128",
         "-f", "lavfi", "-i", f"aevalsrc='0.5*sin(2*PI*1000*t)*between(t,{begin:.6f},{end:.6f})':s=48000:d={float(count / rate):.6f}",
         "-c:v", "libx264", "-qp", "0", "-g", "250", "-c:a", "aac", "-b:a", "192k", *more, str(path)],
        check=True, capture_output=True,
    )
    return path


def seen(path: Path) -> list[int]:
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:v", "-fps_mode", "passthrough", "-vf", "format=yuv420p,extractplanes=y",
                          "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
    stripes = np.frombuffer(raw, np.uint8).reshape(-1, 64, 8, 8)[:, 20:44, :, 2:6].mean(axis=(1, 3))
    return [int(sum(1 << k for k in range(8) if row[k] > 125)) for row in stripes]


def starts(path: Path) -> list[float]:
    done = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=start_time", "-of", "csv=p=0", str(path)],
                          capture_output=True, text=True, check=True)
    return [float(x) for x in done.stdout.split()]


def by_filter(src: Path, out: Path, a: float, b: float) -> None:
    simple_export.run_filter_only(src, out, "", 64, 64, None, trim_in=a, trim_duration=b - a, fps=probe(src).fps)


def by_renderer(src: Path, out: Path, a: float, b: float) -> None:
    fps = probe(src).fps
    renderer.render_export(
        source=src, out=out, target_w=64, target_h=64, canvas=Canvas(), canvas_filter="",
        segments=[Segment(start=0, end=0.2, text=".", words=[])], style=Style(), position=Position(), size=Size(),
        duration=b - a, is_audio_only=False, fps=fps, trim_in=a, trim_duration=b - a,
    )


def by_clips(src: Path, out: Path, a: float, b: float, monkeypatch) -> None:
    monkeypatch.setattr(clips_export, "find_export_file", lambda _id: src)
    clip = Clip(id="c", media_id=A, in_sec=a, out_sec=b)
    output = Output(id="b" * 16, name="x", clips=[clip])
    project = Project(id="c" * 16, name="x", sources=[Source(media_id=A)], outputs=[output])
    job = export_jobs.begin("test-frames")
    try:
        clips_export.render(project, output, lambda _m: [], out, "", lambda _p: None, job, False)
    finally:
        export_jobs.end(job)


def moments(rate: Fraction) -> dict[str, tuple[float, float, int, int]]:
    """Where a clip begins and ends, and the first and last frame it shows."""
    a, b, half = float(20 / rate), float(60 / rate), float(1 / rate / 2)
    return {
        "exact": (a, b, 20, 59),
        "a little late": (a + 0.001, b, 20, 59),
        "late and short": (a + half * 0.4, b - half * 0.4, 20, 59),
        "a little early": (a - 0.001, b, 20, 59),
        "half a frame early": (a - half, b - half, 19, 58),
    }


@pytest.fixture(scope="module", params=RATES, ids=str)
def video(request, tmp_path_factory) -> Path:
    return numbered(tmp_path_factory.mktemp("frames") / "numbered.mp4", request.param)


@pytest.mark.parametrize("way", ["filter", "clips", "renderer"])
def test_every_way_shows_the_same_frames(way, video: Path, tmp_path: Path, monkeypatch, request) -> None:
    if way == "renderer":
        request.getfixturevalue("overlay_page")
    wrong = {}
    for name, (a, b, first, last) in moments(probe(video).fps).items():
        out = tmp_path / f"{len(wrong)}-{name}.mp4"
        if way == "clips":
            by_clips(video, out, a, b, monkeypatch)
        else:
            {"filter": by_filter, "renderer": by_renderer}[way](video, out, a, b)
        got = seen(out)
        if got != list(range(first, last + 1)):
            wrong[name] = got
        assert all(abs(t) < 0.002 for t in starts(out)), (name, starts(out))
    assert not wrong


def test_the_sound_begins_with_the_picture(video: Path, tmp_path: Path, monkeypatch) -> None:
    a, b, *_ = moments(probe(video).fps)["a little late"]
    for way in (by_filter, lambda *x: by_clips(*x, monkeypatch)):
        way(video, tmp_path / "o.mp4", a - 5 / float(probe(video).fps), b)
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(tmp_path / "o.mp4"), "-map", "0:a", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
                             capture_output=True, check=True).stdout
        heard = np.abs(np.frombuffer(raw, np.int16)) > 3000
        assert abs(np.argmax(heard) / 48000 - 5 / float(probe(video).fps)) < 0.024


def test_a_file_without_a_steady_rate(tmp_path: Path) -> None:
    """Matroska keeps milliseconds. Its frames stay as they are, and the next shot is not shown."""
    src = numbered(tmp_path / "a.mkv", RATES[0], "-an")
    assert probe(src).fps is None
    for a in (0.834, 0.835, 0.8335):
        simple_export.run_filter_only(src, tmp_path / "o.mp4", "", 64, 64, None, trim_in=a, trim_duration=2.5025 - a, fps=30)
        assert seen(tmp_path / "o.mp4") == list(range(20, 60))


def test_a_picture_that_begins_after_the_sound(tmp_path: Path) -> None:
    video = numbered(tmp_path / "a.mp4", RATES[1])
    late = tmp_path / "late.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(video), "-itsoffset", "1", "-i", str(video), "-map", "1:v", "-map", "0:a", "-c", "copy", str(late)],
                   check=True, capture_output=True)
    assert frames.on_screen(late, 0) == 0
    assert frames.on_screen(late, 1.85) == pytest.approx(1.84)


def test_past_the_end_and_unreadable(tmp_path: Path, video: Path) -> None:
    fps = float(probe(video).fps)
    assert frames.on_screen(video, 89.5 / fps) == pytest.approx(89 / fps, abs=1e-4)
    (tmp_path / "x.mp4").write_bytes(b"no video")
    assert frames.on_screen(tmp_path / "x.mp4", 1.5) == 1.5
