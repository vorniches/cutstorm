"""Other recordings of the same words: where they are, and what moves where.

A line is read several times, often in one long recording. Its readings are found
by the whole sequence of words, so a phrase said twice does not confuse them, and
a moment of one reading becomes the same word of another.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path

import numpy as np

from .models import Word
from .peaks import SAMPLE_RATE, decode_mono

# What a difference costs: a word heard as another is likelier than one left out.
OTHER, MISSING = 4, 5
# A reading may differ from the line by this share of its words.
MAX_DIFFERENCE = 0.35
# Air left around a reading, where the words next to it leave room.
BEFORE_SEC, AFTER_SEC = 0.15, 0.3


@dataclass(frozen=True)
class Token:
    text: str
    start: float
    end: float
    closes: bool = False  # a sentence


def tokens(words: list[Word]) -> list[Token]:
    """Words as they are compared: no case, no marks, "half-second" as two."""
    out: list[Token] = []
    for w in words:
        parts = re.findall(r"\w+", re.sub(r"['’]", "", w.text.casefold().replace("ё", "е")))
        step = (w.end - w.start) / max(1, len(parts))
        closes = bool(re.search(r"[.!?…]\W*$", w.text))
        out += [Token(p, w.start + i * step, w.start + (i + 1) * step, closes and i == len(parts) - 1) for i, p in enumerate(parts)]
    return out


def readings(line: list[str], said: list[str]) -> list[tuple[int, int, float]]:
    """Stretches of `said` that are the line, in order: from, to, and how alike (0..1)."""
    if not line or not said:
        return []
    # One number holds the cost and the start of a stretch: cost * k - start.
    # The least of them is the cheapest stretch, and of equals the shortest.
    k = len(said) + 1
    codes: dict[str, int] = {}
    heard = np.array([codes.setdefault(t, len(codes)) for t in said], dtype=np.int64)
    steps = np.arange(k, dtype=np.int64) * MISSING * k
    row = -np.arange(k, dtype=np.int64)
    for word in line:
        below = row + MISSING * k
        below[1:] = np.minimum(below[1:], row[:-1] + np.where(heard == codes.get(word, -1), 0, OTHER * k))
        row = np.minimum.accumulate(below - steps) + steps
    cost = -(-row // k)
    start = cost * k - row
    found: list[tuple[int, int, float]] = []
    for end in np.argsort(cost, kind="stable"):
        if cost[end] > MAX_DIFFERENCE * MISSING * len(line):
            break
        a, b = int(start[end]), int(end)
        if a < b and all(b <= x or a >= y for x, y, _ in found):
            found.append((a, b, 1 - float(cost[end]) / (MISSING * len(line))))
    return sorted(found)


def to_sentence(first: int, last: int, line: list[Token], said: list[Token]) -> tuple[int, int]:
    """A word at the edge that was heard otherwise may have been heard as several:
    then the reading goes on to the edge of its sentence, if that is near."""
    if said[first].text != line[0].text:
        first = next((i for i in range(first, max(-1, first - 4), -1) if i == 0 or said[i - 1].closes), first)
    if said[last - 1].text != line[-1].text:
        last = next((i + 1 for i in range(last - 1, min(len(said), last + 3)) if said[i].closes), last)
    return first, last


def moved(t: float, line: list[Token], said: list[Token], pairs: list[tuple[int, int]]) -> tuple[float, bool]:
    """The moment `t` of the line in another reading. False when its word is not there."""
    twin = dict(pairs)
    # The word being said, in a pause the next one, after the end the last.
    at = next((i for i, w in enumerate(line) if t < w.end), len(line) - 1)
    sure = at in twin
    if sure and line[at].start <= t < line[at].end:
        a, b = line[at], said[twin[at]]
        return b.start + (t - a.start) / (a.end - a.start) * (b.end - b.start), True
    left = next(((line[i].end, said[j].end) for i, j in reversed(pairs) if line[i].end <= t), None)
    right = next(((line[i].start, said[j].start) for i, j in pairs if line[i].start > t), None)
    if left and right:
        share = (t - left[0]) / (right[0] - left[0])
        return left[1] + share * (right[1] - left[1]), sure
    here, there = left or right or (t, t)
    return there + t - here, sure


def match(line: list[Word], recording: list[Word], moments: list[float]) -> list[dict]:
    """Every reading of the line in the recording, with the moments of the line moved into it."""
    a, b = tokens(line), tokens(recording)
    out = []
    for first, last, score in readings([t.text for t in a], [t.text for t in b]):
        first, last = to_sentence(first, last, a, b)
        said = b[first:last]
        before = said[0].start - b[first - 1].end if first else 2 * BEFORE_SEC
        after = b[last].start - said[-1].end if last < len(b) else 2 * AFTER_SEC
        in_sec = max(0.0, said[0].start - min(BEFORE_SEC, max(0.0, before / 2)))
        out_sec = said[-1].end + min(AFTER_SEC, max(0.0, after / 2))
        blocks = SequenceMatcher(None, [t.text for t in a], [t.text for t in said], autojunk=False).get_matching_blocks()
        pairs = [(m.a + i, m.b + i) for m in blocks for i in range(m.size)]
        places = [moved(t, a, said, pairs) for t in moments]
        out.append({
            "in_sec": round(in_sec, 3), "out_sec": round(out_sec, 3), "score": round(score, 3),
            "moments": [{"at": round(min(max(t, in_sec), out_sec), 3), "sure": sure} for t, sure in places],
        })
    return out


# ---------- a separate microphone ----------

STEPS = 200  # of the loudness curve, per second


def _curve(path: Path) -> np.ndarray:
    """How the loudness of a recording rises and falls. It is alike in a camera and in a
    microphone, however different they sound."""
    samples = decode_mono(path)
    size = SAMPLE_RATE // STEPS
    blocks = samples[: len(samples) // size * size].reshape(-1, size).astype(np.float32) / 32768
    level = np.log(np.sqrt((blocks ** 2).mean(axis=1)) + 1e-3)
    if len(level) < STEPS or level.std() < 1e-3:
        return np.zeros(0, dtype=np.float32)
    # Slow changes say little about where the words are.
    wide = np.ones(STEPS // 2, dtype=np.float32) / (STEPS // 2)
    level = level - np.convolve(level, wide, mode="same")
    return level / (level.std() or 1)


def offset_between(video: Path, track: Path) -> tuple[float, bool] | None:
    """Seconds to add to a time of the video to get the same moment of the track, and whether
    the two clearly belong together. None when one of them is silent."""
    a, b = _curve(video), _curve(track)
    if not len(a) or not len(b):
        return None
    n = 1 << (len(a) + len(b) - 1).bit_length()
    both = np.fft.irfft(np.fft.rfft(b, n) * np.conj(np.fft.rfft(a, n)), n)
    lags = np.concatenate([both[: len(b)], both[n - len(a) + 1:]])
    best = int(lags.argmax())
    shift = best if best < len(b) else best - len(b) - len(a) + 1
    near = np.zeros(len(lags), dtype=bool)
    for i in range(-STEPS // 2, STEPS // 2 + 1):
        near[(best + i) % len(lags)] = True
    second = float(lags[~near].max()) if (~near).any() else 0.0
    return shift / STEPS, bool(lags[best] > 1.5 * second)
