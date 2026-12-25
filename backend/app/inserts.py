"""Pictures and videos laid over the clips of an export, straight onto its raw frames."""
from __future__ import annotations

import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

import numpy as np

from . import timeline
from .export_jobs import ExportJob
from .ffmpeg_graph import to_sdr
from .projects import Insert
from .timeline import Shown
from .transcribe import ProbeInfo


def fit_steps(
    size: tuple[int, int], rect: tuple[float, float, float, float], target: tuple[int, int],
) -> tuple[list[str], tuple[int, int]]:
    """Filters that leave the part of a picture that is seen when it lies at `rect`, in the size it has there."""
    (w, h), (left, top, sw, sh) = size, rect
    seen_w, seen_h = min(sw, target[0]), min(sh, target[1])
    crop_w, crop_h = min(w, round(seen_w * w / sw)), min(h, round(seen_h * h / sh))
    steps = []
    if (crop_w, crop_h) != (w, h):
        steps.append(
            f"crop={max(1, crop_w)}:{max(1, crop_h)}:{min(w - crop_w, round(max(0, -left) * w / sw))}"
            f":{min(h - crop_h, round(max(0, -top) * h / sh))}:exact=1"
        )
    out_w, out_h = (min(t, max(2, round(v / 2) * 2)) for v, t in ((seen_w, target[0]), (seen_h, target[1])))
    return [*steps, f"scale={out_w}:{out_h}:out_color_matrix=bt709:out_range=tv"], (out_w, out_h)


def _yuv(colour: str) -> tuple[int, int, int]:
    """#rrggbb as BT.709 in video range."""
    r, g, b = (int(colour.lstrip("#")[i:i + 2], 16) / 255 for i in (0, 2, 4))
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return round(16 + 219 * y), round(128 + 224 * (b - y) / 1.8556), round(128 + 224 * (r - y) / 1.5748)


def _planes(frame: np.ndarray, w: int, h: int) -> list[np.ndarray]:
    y, c = w * h, w * h // 4
    return [frame[:y].reshape(h, w), frame[y:y + c].reshape(h // 2, w // 2), frame[y + c:y + 2 * c].reshape(h // 2, w // 2)]


class _Picture:
    """The frames of one insert, read when they are needed."""

    def __init__(self, shown: Shown, path: Path, info: ProbeInfo, target: tuple[int, int], fps: Fraction, job: ExportJob) -> None:
        i = shown.insert
        rect = timeline.laid((info.width, info.height), target, i.mode, i.x, i.y, i.size)
        steps, (self.w, self.h) = fit_steps((info.width, info.height), rect, target)
        self.left, self.top = (min(t - s, max(0, round(at / 2) * 2)) for at, s, t in ((rect[0], self.w, target[0]), (rect[1], self.h, target[1])))
        self.insert = i
        still = info.duration == 0 or path.suffix in (".png", ".jpg")
        chain = ",".join([*([] if still else [f"fps={fps}:start_time=0"]), *(to_sdr() if info.hdr else []), *steps, "format=yuva420p"])
        self._errors = tempfile.TemporaryFile()
        self._proc = subprocess.Popen(
            ["ffmpeg", "-nostats", "-loglevel", "error", "-nostdin", *([] if still else ["-ss", f"{i.in_sec:.6f}"]), "-i", str(path),
             "-map", "0:v:0", "-vf", chain, "-frames:v", str(1 if still else shown.frames), "-f", "rawvideo", "-pix_fmt", "yuva420p", "pipe:1"],
            stdout=subprocess.PIPE, stderr=self._errors,
        )
        job.track(self._proc)
        self._ended = False
        self.colour: list[np.ndarray] = []
        self.alpha: list[np.ndarray] | None = None  # None: nothing shines through

    def next(self) -> None:
        """Go on to the next frame. A picture stays, and so does the last frame of a video."""
        if self._ended:
            return
        size = self.w * self.h
        data = self._proc.stdout.read(size * 5 // 2)
        if len(data) < size * 5 // 2:
            self._ended = True
            if not self.colour:
                self._proc.wait()
                self._errors.seek(0)
                raise RuntimeError(f"no picture in {self.insert.name or 'an insert'}: {self._errors.read().decode('utf-8', 'replace')[-500:]}")
            return
        frame = np.frombuffer(data, np.uint8)
        self.colour = _planes(frame, self.w, self.h)
        alpha = frame[size * 3 // 2:].reshape(self.h, self.w).astype(np.uint16)
        if alpha.min() == 255:
            self.alpha = None
        else:
            small = (alpha[::2, ::2] + alpha[1::2, ::2] + alpha[::2, 1::2] + alpha[1::2, 1::2] + 2) // 4
            self.alpha = [alpha, small, small]

    def lay_on(self, planes: list[np.ndarray]) -> None:
        for n, (under, own) in enumerate(zip(planes, self.colour)):
            k = 1 if n == 0 else 2
            part = under[self.top // k:(self.top + self.h) // k, self.left // k:(self.left + self.w) // k]
            if self.alpha is None:
                part[:] = own
            else:
                a = self.alpha[n]
                part[:] = (own * a + part * (255 - a) + 127) // 255

    def close(self) -> None:
        if self._proc.poll() is None:
            self._proc.kill()
        self._proc.stdout.close()
        self._proc.wait()
        self._errors.close()


class InsertLayer:
    """Lays the inserts over the frames of an output, which have to come in order."""

    def __init__(
        self, shown: list[Shown], media: dict[str, tuple[Path, ProbeInfo]], background: str,
        target: tuple[int, int], fps: Fraction, job: ExportJob,
    ) -> None:
        self._shown, self._media, self._target, self._fps, self._job = shown, media, target, fps, job
        self._open: dict[int, _Picture] = {}
        self._background = _yuv(background)

    def over(self, n: int, frame: bytes) -> bytes | np.ndarray:
        """Frame number `n` with everything that lies over it."""
        now = [k for k, s in enumerate(self._shown) if s.first_frame <= n < s.first_frame + s.frames]
        for k in [k for k in self._open if k not in now]:
            self._open.pop(k).close()
        if not now:
            return frame
        made = np.frombuffer(frame, np.uint8).copy()
        planes = _planes(made, *self._target)
        for k in now:
            s = self._shown[k]
            if k not in self._open:
                self._open[k] = _Picture(s, *self._media[s.insert.media_id], self._target, self._fps, self._job)
            picture = self._open[k]
            picture.next()
            if s.insert.backdrop:
                for plane, value in zip(planes, self._background):
                    plane[:] = value
            picture.lay_on(planes)
        return made

    def close(self) -> None:
        for picture in self._open.values():
            picture.close()
        self._open.clear()
