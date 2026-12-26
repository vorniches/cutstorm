"""Where the clips of an output and what is pinned to them lie in time, and which captions they show.

`frontend/src/project/timeline.ts` does the same for the preview; both are
tested against `tests/cases/timeline_cases.json`.
"""
from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction
from typing import Callable

from .models import Segment, Word
from .projects import Clip, Effect, Fit, Frame, Insert, Output, Pin, Project, Track

# Clips this close together show the source without a cut.
JOIN_EPS = 1e-3


@dataclass(frozen=True)
class Placed:
    """A clip on the output's timeline, on whole frames."""
    clip: Clip
    first_frame: int
    frames: int
    fps: Fraction

    @property
    def start(self) -> float:
        return float(self.first_frame / self.fps)

    @property
    def end(self) -> float:
        return float((self.first_frame + self.frames) / self.fps)


def continues(a: Clip, b: Clip) -> bool:
    return a.media_id == b.media_id and abs(a.out_sec - b.in_sec) <= JOIN_EPS


def _same_look(a: Clip, b: Clip) -> bool:
    """One picture could show both. A move "until the end" ends in each clip by itself."""
    def moves(c: Clip) -> list[dict]:
        return [m.model_dump(exclude={"id", "check", "was"}) for m in c.moves]
    return a.volume == b.volume and a.frame == b.frame and a.fit == b.fit and moves(a) == moves(b) and all(m.duration != "next" for m in a.moves)


def merged(clips: list[Clip]) -> list[Clip]:
    """Clips that only a split separates, put back together."""
    out: list[Clip] = []
    for clip in clips:
        last = out[-1] if out else None
        if last and continues(last, clip) and _same_look(last, clip):
            out[-1] = last.model_copy(update={"out_sec": clip.out_sec})
        else:
            out.append(clip)
    return out


def place(clips: list[Clip], fps: Fraction) -> list[Placed]:
    out: list[Placed] = []
    at = 0
    for clip in clips:
        frames = max(1, round(Fraction(clip.out_sec - clip.in_sec) * fps))
        out.append(Placed(clip, at, frames, fps))
        at += frames
    return out


@dataclass(frozen=True)
class Shown:
    """An insert on the output's timeline."""
    insert: Insert
    first_frame: int
    frames: int
    fps: Fraction
    # Frames of its motions that there is room for, outside of `frames`.
    before: int = 0
    after: int = 0

    @property
    def begin(self) -> int:
        return self.first_frame - self.before

    @property
    def count(self) -> int:
        return self.before + self.frames + self.after


@dataclass(frozen=True)
class Heard:
    """Sound under the output, in seconds of it."""
    track: Track
    start: float
    end: float


class Pins:
    """Finds pinned moments in the output. `placed` may have split clips put back together."""

    def __init__(self, clips: list[Clip], placed: list[Placed]) -> None:
        self._where: dict[str, tuple[Clip, Placed]] = {}
        rest = iter(placed)
        now = next(rest, None)
        for clip in clips:
            if now is None:
                break
            self._where.setdefault(clip.id, (clip, now))
            if clip.out_sec == now.clip.out_sec:
                now = next(rest, None)
        self._order = {id_: i for i, id_ in enumerate(self._where)}
        self._total = placed[-1].first_frame + placed[-1].frames if placed else 0

    def _frame(self, clip_id: str, at: float) -> int:
        clip, p = self._where[clip_id]
        at = min(max(at, clip.in_sec), clip.out_sec)
        return p.first_frame + min(p.frames, round(Fraction(at - p.clip.in_sec) * p.fps))

    def inserts(self, inserts: list[Insert]) -> list[Shown]:
        """In the order they are laid over each other. Of an insert that is partly cut away, the rest is shown."""
        found = [(self._frame(i.start.clip, i.start.at), i) for i in inserts if i.start.clip in self._where]
        found.sort(key=lambda x: x[0])
        out = []
        for first, i in found:
            clip, p = self._where[i.start.clip]
            if i.end == "next":
                last = next((f for f, _ in found if f > first), self._total)
            elif isinstance(i.end, Pin):
                last = self._frame(i.end.clip, i.end.at) if i.end.clip in self._where else 0
                if self._order.get(i.end.clip, -1) < self._order[i.start.clip]:
                    # The clip it ended in is gone or was moved before this one.
                    last = self._frame(i.start.clip, clip.out_sec)
            else:
                left = i.end - max(0.0, clip.in_sec - i.start.at)
                last = first + round(Fraction(left) * p.fps) if i.start.at < clip.out_sec else first
            last = min(last, self._total)
            if last > first:
                before, after = (round(Fraction(m.duration) * p.fps) if m else 0 for m in (i.enter, i.leave))
                out.append(Shown(i, first, last - first, p.fps, min(before, first), min(after, self._total - last)))
        return out

    def effects(self, effects: list[Effect]) -> list[tuple[Effect, float]]:
        """The effects that are heard, and when they start. That can be before the output does."""
        out = []
        for e in effects:
            if e.at.clip in self._where:
                clip, p = self._where[e.at.clip]
                if clip.in_sec <= e.at.at <= clip.out_sec:
                    out.append((e, p.start + e.at.at - p.clip.in_sec - e.lead))
        return out


    def tracks(self, tracks: list[Track]) -> list[Heard]:
        """The sound under the output, and when it is heard. A moment whose clip is gone is the start or the end of all."""
        fps = next((p.fps for _, p in self._where.values()), Fraction(1))
        total = float(self._total / fps)

        def time(at: Pin | float | None, otherwise: float) -> float:
            if isinstance(at, Pin):
                return float(self._frame(at.clip, at.at) / fps) if at.clip in self._where else otherwise
            return otherwise if at is None else at

        out = []
        for t in tracks:
            start, end = time(t.start, 0.0), min(time(t.end, total), total)
            if not t.loop and t.duration is not None:
                end = min(end, start + t.duration - t.in_sec)
            if end > start:
                out.append(Heard(t, start, end))
        return out


def voices(
    placed: list[Placed], heard: list[Heard], project: Project, output: Output, spoken: Callable[[str], list[tuple[float, float]]],
) -> list[tuple[float, float]]:
    """When somebody speaks in an output: in its clips, and in the sound under it that is a voice. `spoken` gives
    that for a file; for one without sound it is empty."""
    out: list[tuple[float, float]] = []

    def add(file: str, start: float, end: float, shift: float) -> None:
        for a, b in spoken(file):
            a, b = max(a, start), min(b, end)
            if b - a > 0.02:
                out.append((a + shift, b + shift))

    for p in placed:
        source, clip = project.source(p.clip.media_id), p.clip
        if clip.volume == 0:
            continue
        if output.source_volume * source.volume > 0:
            add(clip.media_id, clip.in_sec, clip.out_sec, p.start - clip.in_sec)
        for t in source.linked_tracks:
            if t.volume > 0:
                add(t.id, clip.in_sec + t.offset, clip.out_sec + t.offset, p.start - clip.in_sec - t.offset)
    for h in heard:
        if h.track.role == "voice" and h.track.volume > 0:
            add(h.track.id, h.track.in_sec, h.track.in_sec + h.end - h.start, h.start - h.track.in_sec)
    return sorted(out)


def captions(placed: list[Placed], transcript: Callable[[str], list[Segment]]) -> list[Segment]:
    """Captions of the clips in output time; `transcript` gives those of a media file."""
    out: list[Segment] = []
    for i, p in enumerate(placed):
        clip = p.clip
        joined_left = i > 0 and continues(placed[i - 1].clip, clip)
        joined_right = i + 1 < len(placed) and continues(clip, placed[i + 1].clip)

        def shown(w: Word) -> bool:
            middle = (w.start + w.end) / 2
            left = middle >= clip.in_sec if joined_left else w.end > clip.in_sec
            right = middle < clip.out_sec if joined_right else w.start < clip.out_sec
            return left and right

        def moved(t: float) -> float:
            return min(max(t, clip.in_sec), clip.out_sec) - clip.in_sec + p.start

        for s in transcript(clip.media_id):
            if s.end <= clip.in_sec or s.start >= clip.out_sec:
                continue
            words = [Word(start=moved(w.start), end=moved(w.end), text=w.text) for w in s.words if shown(w)]
            if s.words and not words:
                continue
            text = " ".join(w.text for w in words).strip() if words else s.text
            out.append(Segment(start=moved(s.start), end=min(moved(s.end), p.end), text=text, words=words))
    return out


def track_captions(heard: list[Heard], track: str, segments: list[Segment]) -> list[Segment]:
    """Captions of a sound under the output: its words, where it is heard. Of one that begins again, the first round."""
    out: list[Segment] = []
    for h in heard:
        t = h.track
        if t.id != track:
            continue
        if t.plain:
            return segments
        first, last, shift = t.in_sec, t.in_sec + h.end - h.start, h.start - t.in_sec

        def moved(at: float) -> float:
            return min(max(at, first), last) + shift

        for s in segments:
            words = [Word(start=moved(w.start), end=moved(w.end), text=w.text) for w in s.words if w.end > first and w.start < last]
            if s.end <= first or s.start >= last or s.words and not words:
                continue
            text = " ".join(w.text for w in words).strip() if words else s.text
            out.append(Segment(start=moved(s.start), end=moved(s.end), text=text, words=words))
    return sorted(out, key=lambda s: s.start)


def framed(
    src: tuple[int, int], target: tuple[int, int], mode: str, x: float, y: float, zoom: float,
) -> tuple[float, float, float, float]:
    """Where the whole source picture lands in the target: left, top, width, height.
    Parts outside the target are cut off."""
    sw, sh = src
    tw, th = target
    scale = (max if mode == "fill" else min)(tw / sw, th / sh) * zoom
    w, h = sw * scale, sh * scale
    # What overflows is shifted by x/y; what is smaller is centred.
    left = (tw - w) * (x / 100 if w > tw else 0.5)
    top = (th - h) * (y / 100 if h > th else 0.5)
    return left, top, w, h


def region(fit: Fit) -> tuple[float, float, float, float]:
    """The part of a picture that stands for the whole of it: left, top, width, height, all 0..1. It goes past
    the picture where the picture was moved away from an edge."""
    k = 1 / fit.scale
    return (0.5 - (0.5 + fit.x) * k), (0.5 - (0.5 + fit.y) * k), k, k


def laid(
    src: tuple[int, int], target: tuple[int, int], mode: str, x: float, y: float, size: float,
) -> tuple[float, float, float, float]:
    """Where an insert lands in the target: left, top, width, height."""
    sw, sh = src
    tw, th = target
    scale = (max if mode == "fill" else min)(tw / sw, th / sh) * size
    w, h = sw * scale, sh * scale
    return (tw - w) * x / 100, (th - h) * y / 100, w, h


Rect = tuple[float, float, float, float]


def eased(curve: str, p: float) -> float:
    p = min(max(p, 0.0), 1.0)
    if curve == "smooth":
        return p * p * p * (p * (6 * p - 15) + 10)
    if curve == "out":
        return 1 - (1 - p) ** 3
    return p


def camera(clip: Clip, rect_of: Callable[[Frame | None], Rect]) -> Callable[[float], Rect]:
    """Where the picture of a clip lies at a time of its source; `rect_of` says it for a frame that stands still."""
    base = rect_of(clip.frame)
    stages: list[tuple[float, float, Rect, Rect, str]] = []

    def at(t: float) -> Rect:
        for start, long, a, b, curve in reversed(stages):
            if t >= start - 1e-6:
                k = eased(curve, (t - start) / long) if long > 0 else 1.0
                return tuple(x + (y - x) * k for x, y in zip(a, b))
        return base

    moves = sorted(clip.moves, key=lambda m: m.at)
    for m, after in zip(moves, [*moves[1:], None]):
        until = min(after.at, clip.out_sec) if after else clip.out_sec
        stages.append((m.at, until - m.at if m.duration == "next" else m.duration, at(m.at), rect_of(m.frame), m.curve))
    return at


def pose(s: Shown, rect: Rect, target: tuple[int, int], n: int) -> tuple[Rect, float, float]:
    """An insert that rests at `rect`, in frame `n` of the output: where it is, how opaque it is,
    and how much of the clips its backdrop hides."""
    i = s.insert
    left, top, w, h = rect
    shade = back = 1.0
    for motion, gone in ((i.enter, s.first_frame - n), (i.leave, n - (s.first_frame + s.frames - 1))):
        if motion is None or gone <= 0:
            continue
        p = max(0.0, 1 - gone / (round(Fraction(motion.duration) * s.fps) + 1))
        there = eased("out", p)
        if motion.kind == "fly":
            away = 1 - there
            if motion.side in ("left", "right"):
                left += away * (target[0] - left if motion.side == "right" else -left - w)
            else:
                top += away * (target[1] - top if motion.side == "bottom" else -top - h)
        elif motion.kind == "zoom":
            k = 0.6 + 0.4 * there
            left, top, w, h = left + w * (1 - k) / 2, top + h * (1 - k) / 2, w * k, h * k
            shade *= there
        else:
            shade *= p
        back *= p if motion.kind == "fade" else there
    if i.push:
        k = 1 + i.push * (n - s.begin) / max(1, s.count - 1)
        left, top, w, h = left + w * (1 - k) / 2, top + h * (1 - k) / 2, w * k, h * k
    return (left, top, w, h), shade, back
