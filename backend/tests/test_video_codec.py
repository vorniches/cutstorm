from __future__ import annotations

import subprocess
from fractions import Fraction

import pytest

from app import video_codec
from app.transcribe import _steady_fps


@pytest.mark.parametrize("stream, fps", [
    ({"r_frame_rate": "30/1", "time_base": "1/15360"}, Fraction(30)),
    ({"r_frame_rate": "30000/1001", "time_base": "1/30000"}, Fraction(30000, 1001)),
    ({"r_frame_rate": "30/1", "time_base": "1/1000"}, None),  # Matroska: 33 ms is not 1/30 s
    ({"r_frame_rate": "600/1", "time_base": "1/600"}, None),  # variable frame rate
    ({"r_frame_rate": "0/0", "time_base": "1/90000"}, None),
    ({}, None),
])
def test_steady_fps(stream, fps):
    assert _steady_fps(stream) == fps


def test_x264_is_used_when_the_hardware_encoder_does_not_open(monkeypatch):
    monkeypatch.setattr(video_codec, "_hardware_works", lambda w, h: False)
    assert video_codec.h264_args(1080, 1920, 30) == video_codec.SOFTWARE


def test_bitrate_follows_frame_size_and_rate(monkeypatch):
    monkeypatch.setattr(video_codec, "_hardware_works", lambda w, h: True)

    def rate(*size):
        args = video_codec.h264_args(*size)
        return int(args[args.index("-b:v") + 1])

    assert 15e6 < rate(1080, 1920, 30) < 17e6
    assert rate(1080, 1920, 60) == pytest.approx(2 * rate(1080, 1920, 30), abs=1)


def test_chosen_encoder_really_encodes(tmp_path):
    out = tmp_path / "o.mp4"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=d=0.5:s=640x360:r=30",
         *video_codec.h264_args(640, 360, 30), str(out)],
        check=True,
    )
    assert out.stat().st_size > 0
