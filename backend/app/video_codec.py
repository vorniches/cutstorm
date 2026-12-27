"""H.264 encoder settings shared by every export path.

Apple's hardware encoder is used where ffmpeg can really open it for the frame
size at hand; everywhere else, including the Docker image, x264 does the job.
"""
from __future__ import annotations

import functools
import logging
import subprocess
from fractions import Fraction

log = logging.getLogger(__name__)

# About 16 Mbit/s for 1080x1920 at 30 fps: measured no worse than the x264
# slow/crf 16 it replaced. The encoder's constant-quality mode fell
# behind on dark, flat scenes, hence a bitrate.
BITS_PER_PIXEL = 0.26
SOFTWARE = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p"]


def h264_args(width: int, height: int, fps: Fraction | int) -> list[str]:
    """ffmpeg output options for the best encoder this machine has."""
    if not _hardware_works(width, height):
        return SOFTWARE
    bitrate = int(width * height * fps * BITS_PER_PIXEL)
    return ["-c:v", "h264_videotoolbox", "-b:v", str(bitrate), "-profile:v", "high", "-pix_fmt", "yuv420p"]


@functools.lru_cache(maxsize=64)
def _hardware_works(width: int, height: int) -> bool:
    # A build can list the encoder and still fail to open it, and it has size
    # limits x264 does not have, so try it on a few black frames.
    probe = subprocess.run(
        ["ffmpeg", "-nostats", "-loglevel", "error",
         "-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:r=30:d=0.1",
         "-c:v", "h264_videotoolbox", "-b:v", "1M", "-profile:v", "high", "-pix_fmt", "yuv420p",
         "-f", "null", "-"],
        capture_output=True,
    )
    log.info("video_codec.probe size=%dx%d hardware=%s", width, height, probe.returncode == 0)
    return probe.returncode == 0


def clear_args(crf: int = 18) -> list[str]:
    """VP9 that keeps transparency. The frames have to come as yuva420p."""
    return ["-c:v", "libvpx-vp9", "-crf", str(crf), "-b:v", "0", "-deadline", "realtime", "-cpu-used", "6", "-row-mt", "1",
            "-auto-alt-ref", "0", "-colorspace", "bt709", "-color_range", "tv"]
