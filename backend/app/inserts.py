"""Pictures and videos laid over the clips of an export, straight onto its raw frames."""
from __future__ import annotations

import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path

import numpy as np

from . import frames as frames_mod, timeline
from .export_jobs import ExportJob
from .ffmpeg_graph import to_sdr
from .moving import moving_steps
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
        self.insert, self.shown = i, shown
        self.still = still = info.duration == 0 or path.suffix in (".png", ".jpg")
        size = info.width, info.height
        steps = self._place(size, timeline.laid(size, target, i.mode, i.x, i.y, i.size), target)
        # Moving ones make a frame for every pose, whatever the file has.
        frames = shown.count if isinstance(self, _Moving) or not still else 1
        chain = ",".join([*([] if still else [f"fps={fps}:start_time=0"]), *(to_sdr() if info.hdr else []), *steps, "format=yuva420p"])
        self._errors = tempfile.TemporaryFile()
        self._proc = subprocess.Popen(
            ["ffmpeg", "-nostats", "-loglevel", "error", "-nostdin", *([] if still else [*info.reader, *frames_mod.seek(frames_mod.on_screen(path, i.in_sec))]), "-i", str(path),
             "-map", "0:v:0", "-vf", chain, "-frames:v", str(frames), "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "yuva420p", "pipe:1"],
            stdout=subprocess.PIPE, stderr=self._errors,
        )
        job.track(self._proc)
        self._ended = False
        self.colour: list[np.ndarray] = []
        self.alpha: list[np.ndarray] | None = None  # None: nothing shines through

    # How much of the clips its backdrop hides.
    back = 1.0

    def _place(self, size: tuple[int, int], rect: tuple[float, float, float, float], target: tuple[int, int]) -> list[str]:
        steps, (self.w, self.h) = fit_steps(size, rect, target)
        self.left, self.top = (min(t - s, max(0, round(at / 2) * 2)) for at, s, t in ((rect[0], self.w, target[0]), (rect[1], self.h, target[1])))
        return steps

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


# Black in video range. Moving pictures come multiplied by their alpha, which leaves black where nothing is.
_BLACK = (16.0, 128.0, 128.0)


class _Moving(_Picture):
    """An insert that comes, goes or grows. Its frames are as large as the output."""

    def _place(self, size: tuple[int, int], rect: tuple[float, float, float, float], target: tuple[int, int]) -> list[str]:
        self.left = self.top = 0
        self.w, self.h = target
        s = self.shown
        self._poses = [timeline.pose(s, rect, target, s.begin + n) for n in range(s.count)]
        self._n = -1
        # The last frame stays while the picture still moves.
        hold = "tpad=stop=-1:stop_mode=clone"
        if self.still:
            hold = "loop=loop=-1:size=1:start=0,setpts=N"
        steps = moving_steps(size, [p[0] for p in self._poses], target, None)
        # A still picture is only scaled once.
        cut = next(i for i, step in enumerate(steps) if step.startswith("perspective"))
        return [*steps[:cut], hold, *steps[cut:]]

    def next(self) -> None:
        super().next()
        self._n += 1

    @property
    def back(self) -> float:
        return self._poses[self._n][2]

    def lay_on(self, planes: list[np.ndarray]) -> None:
        (left, top, w, h), shade, _ = self._poses[self._n]
        x0, y0 = (max(0, int(v) // 2 * 2 - 2) for v in (left, top))
        x1, y1 = min(self.w, int(left + w) // 2 * 2 + 4), min(self.h, int(top + h) // 2 * 2 + 4)
        if x1 <= x0 or y1 <= y0 or shade == 0:
            return
        alpha = self.alpha or [np.full((1, 1), 255)] * 3
        for n, (under, own) in enumerate(zip(planes, self.colour)):
            k = 1 if n == 0 else 2
            area = slice(y0 // k, y1 // k), slice(x0 // k, x1 // k)
            a = alpha[n][area] if self.alpha else alpha[n]
            black = _BLACK[n]
            part = under[area]
            made = (own[area] - np.float32(black)) * np.float32(shade) + (part - np.float32(black)) * (1 - a * np.float32(shade / 255)) + np.float32(black)
            part[:] = np.clip(np.rint(made), 0, 255)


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
        now = [k for k, s in enumerate(self._shown) if s.begin <= n < s.begin + s.count]
        for k in [k for k in self._open if k not in now]:
            self._open.pop(k).close()
        if not now:
            return frame
        made = np.frombuffer(frame, np.uint8).copy()
        planes = _planes(made, *self._target)
        for k in now:
            s = self._shown[k]
            if k not in self._open:
                moves = s.before or s.after or s.insert.push
                self._open[k] = (_Moving if moves else _Picture)(s, *self._media[s.insert.media_id], self._target, self._fps, self._job)
            picture = self._open[k]
            picture.next()
            if s.insert.backdrop:
                for plane, value in zip(planes, self._background):
                    plane[:] = value if picture.back == 1 else np.rint(plane + (np.float32(value) - plane) * np.float32(picture.back))
            picture.lay_on(planes)
        return made

    def close(self) -> None:
        for picture in self._open.values():
            picture.close()
        self._open.clear()
