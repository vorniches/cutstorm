"""Which frame of a file a moment falls on, so that every export begins with the same one."""
from __future__ import annotations

import functools
import json
import logging
import math
import subprocess
from pathlib import Path

log = logging.getLogger("cutstorm")

# A moment this close before a frame, in parts of a frame, means that frame: times are often rounded down.
NEARLY = 0.1
# Reading begins this long before the frame, in seconds, so that rounding cannot lose it.
BEFORE = 0.0005


def on_screen(path: Path, at: float) -> float:
    """When the frame that is seen at `at` begins, in seconds of the file. `at` itself when that cannot be told."""
    try:
        return _on_screen(str(path), Path(path).stat().st_mtime_ns, round(at, 6))
    except (OSError, subprocess.SubprocessError, ValueError, KeyError) as exc:
        log.warning("frames.unknown path=%s at=%.6f: %s", Path(path).name, at, exc)
        return at


@functools.lru_cache(maxsize=4096)
def _on_screen(path: str, _changed: int, at: float) -> float:
    zero = _zero(path, _changed)
    # Packets come in the order they are decoded: read on far enough to have seen every frame before `at`.
    done = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-read_intervals", f"{at + zero:.6f}%{at + zero + 1:.6f}",
         "-show_entries", "packet=pts_time,flags", "-of", "json", path],
        capture_output=True, text=True, check=True, timeout=60,
    )
    times = sorted({float(p["pts_time"]) - zero for p in json.loads(done.stdout).get("packets", [])
                    if "pts_time" in p and "D" not in p.get("flags", "")})
    before = [t for t in times if t <= at + 1e-6]
    after = next((t for t in times if t > at + 1e-6), None)
    if not before:
        # The picture begins later than the file does.
        return at if after is None or after - at > 0.05 else after
    if after is not None and after - at <= NEARLY * (after - before[-1]):
        return after
    return before[-1]


@functools.lru_cache(maxsize=1024)
def _zero(path: str, _changed: int) -> float:
    """Where the clock of the file begins. ffmpeg and browsers count from there."""
    done = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", path],
                          capture_output=True, text=True, check=True, timeout=60)
    try:
        return float(done.stdout.strip())
    except ValueError:
        return 0.0


def seek(start: float) -> list[str]:
    """Input options that make the frame beginning at `start` the first one."""
    return ["-ss", f"{start - BEFORE:.6f}"] if start > BEFORE else []


def lasting(seconds: float) -> list[str]:
    """Output options for this length. Rounded up: a millionth of a second too little hides the last frame."""
    return ["-t", f"{math.ceil(seconds * 1e6 - 1e-3) / 1e6:.6f}"]
