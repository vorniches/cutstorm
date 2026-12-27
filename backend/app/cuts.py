"""Where the shots of a video change."""
from __future__ import annotations

import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import projects
from .storage import edit_meta
from .transcribe import probe

# Looked through and remembered in pieces of this many seconds.
PIECE = 60
# A weaker change than this is not remembered.
WEAKEST = 0.1
# The most that one request may ask for, in seconds.
LONGEST = 900

_FOUND = re.compile(r"pts_time:(-?[\d.]+).*?scene_score=([\d.]+)", re.S)
_workers = ThreadPoolExecutor(max_workers=3, thread_name_prefix="cuts")


def _look(path: Path, number: int) -> list[list[float]]:
    # A frame is compared with the one before it, so begin a little earlier.
    start = max(0.0, number * PIECE - 1.0)
    done = subprocess.run(
        ["ffmpeg", "-nostats", "-loglevel", "error", "-nostdin", "-ss", f"{start:.6f}", "-t", f"{(number + 1) * PIECE - start + 0.5:.6f}",
         "-i", str(path), "-map", "0:v:0", "-vf", f"scale=320:-2,select='gte(scene,{WEAKEST})',metadata=print:key=lavfi.scene_score:file=-",
         "-f", "null", "-"],
        capture_output=True, text=True, errors="replace",
    )
    if done.returncode != 0:
        raise RuntimeError(done.stderr[-300:] or "the video cannot be read")
    found = ((float(t) + start, float(score)) for t, score in _FOUND.findall(done.stdout))
    return [[round(t, 6), round(score, 3)] for t, score in found if number * PIECE <= t < (number + 1) * PIECE and t > 0]


def find(media_id: str, path: Path, first: float, last: float, threshold: float) -> dict:
    """The first frame of every new shot between two times, and how large the change is, from 0 to 1."""
    info = probe(path)
    last = min(last, info.duration)
    known: dict = (projects.read_media(media_id) or {}).get("cuts") or {}
    numbers = range(int(first // PIECE), int(last // PIECE) + 1) if last > first else range(0)
    missing = [n for n in numbers if str(n) not in known]
    if missing:
        new = {str(n): found for n, found in zip(missing, _workers.map(lambda n: _look(path, n), missing))}
        known = {**known, **new}
        edit_meta(media_id, lambda d: d.update(cuts={**(d.get("cuts") or {}), **new}))
    cuts = [
        {"at": at, "frame": round(at * info.fps) if info.fps else None, "score": score}
        for n in numbers for at, score in known[str(n)] if first <= at <= last and score >= threshold
    ]
    return {"fps": [info.fps.numerator, info.fps.denominator] if info.fps else None, "from": first, "to": last, "cuts": cuts}
