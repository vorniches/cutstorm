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
from typing import Callable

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


Anchor = tuple[float, float]
# So many words in a row may be heard otherwise and still be known by their neighbours.
MAX_REPLACED = 3


def _blocks(line: list[str], said: list[str]) -> list[tuple[str, int, int, int, int]]:
    return SequenceMatcher(None, line, said, autojunk=False).get_opcodes()


class _Way:
    """From the times of one reading to the times of another."""

    def __init__(self, line: list[Token], said: list[Token], edges: Anchor | None = None, into: Anchor | None = None) -> None:
        self._line, self._known = line, [False] * len(line)
        anchors: list[Anchor] = []
        for tag, i1, i2, j1, j2 in _blocks([t.text for t in line], [t.text for t in said]):
            # What stands between the same words is the same place, whatever was heard there.
            near = tag == "replace" and max(i2 - i1, j2 - j1) <= MAX_REPLACED
            if tag == "equal" or (near and i2 - i1 == j2 - j1):
                for a, b in zip(line[i1:i2], said[j1:j2]):
                    anchors += [(a.start, b.start), (a.end, b.end)]
            elif near:
                anchors += [(line[i1].start, said[j1].start), (line[i2 - 1].end, said[j2 - 1].end)]
            if tag == "equal" or near:
                self._known[i1:i2] = [True] * (i2 - i1)
        if edges and into:
            # The start of a clip stays its start, and the end its end.
            inside = [(a, b) for a, b in anchors if edges[0] < a < edges[1] and into[0] < b < into[1]]
            anchors = [(edges[0], into[0]), *inside, (edges[1], into[1])]
        self._edges = edges if into else None
        self._anchors = anchors

    def to(self, t: float) -> tuple[float, bool]:
        """The same moment in the other reading. False when its word is not there."""
        if not self._anchors:
            return t, False
        at_edge = self._edges is not None and min(abs(t - e) for e in self._edges) < 1e-3
        # The word being said, in a pause the next one, after the end the last.
        word = next((i for i, w in enumerate(self._line) if t < w.end), len(self._line) - 1)
        sure = at_edge or (word >= 0 and self._known[word])
        after = next((i for i, (a, _) in enumerate(self._anchors) if a > t), len(self._anchors))
        if after in (0, len(self._anchors)):
            here, there = self._anchors[min(after, len(self._anchors) - 1)]
            return there + t - here, sure
        (a, there), (b, until) = self._anchors[after - 1], self._anchors[after]
        return there + (t - a) / (b - a) * (until - there), sure


def written(text: str) -> list[Word]:
    """A text as words that are "said" one a second: only their order counts."""
    return [Word(start=i, end=i + 0.8, text=w) for i, w in enumerate(text.split())]


def match(
    line: list[Word], recording: list[Word], moments: list[float], text: str | None = None,
    edges: Anchor | None = None, into: Anchor | None = None,
) -> list[dict]:
    """Every reading of the line in the recording, with the moments of the line moved into it.

    `text` is what the line should say: it is looked for instead of what was heard. `edges` are those of
    the line, `into` the ones chosen in the recording; without them a reading ends where its words do."""
    a, b = tokens(line), tokens(recording)
    script = tokens(written(text)) if text and text.strip() else []
    wanted = script or a
    out = []
    for first, last, score in readings([t.text for t in wanted], [t.text for t in b]):
        first, last = to_sentence(first, last, wanted, b)
        said = b[first:last]
        before = said[0].start - b[first - 1].end if first else 2 * BEFORE_SEC
        after = b[last].start - said[-1].end if last < len(b) else 2 * AFTER_SEC
        in_sec, out_sec = into or (
            max(0.0, said[0].start - min(BEFORE_SEC, max(0.0, before / 2))),
            said[-1].end + min(AFTER_SEC, max(0.0, after / 2)),
        )
        ways = [_Way(a, said, edges, (in_sec, out_sec))] if a else []
        # Two readings heard differently may both be known by the text.
        through = (_Way(a, script), _Way(script, said)) if a and script else None
        places = []
        for t in moments if ways else []:
            at, sure = ways[0].to(t)
            if not sure and through:
                between, known = through[0].to(t)
                there, still = through[1].to(between)
                if known and still:
                    at, sure = there, True
            places.append({"at": round(min(max(at, in_sec), out_sec), 3), "sure": sure})
        out.append({
            "in_sec": round(in_sec, 3), "out_sec": round(out_sec, 3), "score": round(score, 3), "moments": places,
            "spelling": spelling(text, recording, said) if script else [],
        })
    return out


# ---------- the spelling of a text ----------

# A longer stretch without a common word is another text.
MAX_DIFFERENT = 8

# Letters that sound alike get one sign; the vowels say little about a word heard wrongly.
_SOUNDS = [("tch", "j"), ("dge", "j"), ("zh", "j"), ("sh", "j"), ("ch", "j"), ("ph", "f"), ("ck", "k"), ("x", "ks"),
           ("c", "k"), ("q", "k"), ("g", "k"), ("z", "s"), ("v", "f"), ("w", "f"), ("b", "p"), ("d", "t"),
           ("ж", "j"), ("ш", "j"), ("щ", "j"), ("ч", "j"), ("з", "с"), ("в", "ф"), ("б", "п"), ("д", "т"), ("г", "к")]
_SILENT = re.compile(r"[aeiouyhаеёиоуыэюяйьъ]")
_ENDING = re.compile(r"(s|es|d|ed|en|n|ing|er|ly)?")


def _sound(word: str) -> str:
    for letters, sign in _SOUNDS:
        word = word.replace(letters, sign)
    return re.sub(r"(.)\1+", r"\1", _SILENT.sub("", word))


def _misheard(meant: str, heard: str, name: bool) -> float:
    """How sure it is that what was heard is the meant word written wrongly. 0: it is another word."""
    if meant == heard:
        return 1
    if not name:
        # "cares" for "cared" was said that way.
        same = next((i for i, (x, y) in enumerate(zip(meant, heard)) if x != y), min(len(meant), len(heard)))
        if same >= 3 and _ENDING.fullmatch(meant[same:]) and _ENDING.fullmatch(heard[same:]):
            return 0
    a, b = _sound(meant), _sound(heard)
    if min(len(a), len(b)) < 2:
        return float(a == b and SequenceMatcher(None, meant, heard).ratio() >= 0.6)
    ratio = SequenceMatcher(None, a, b).ratio()
    return ratio if ratio >= (0.6 if name else 0.8) else 0


def _core(word: str) -> tuple[str, str, str]:
    """The marks before a word, the word, and the marks after it."""
    return re.fullmatch(r"(\W*)(.*?)(\W*)", word.strip(), re.S).groups()


def _paired(i1: int, i2: int, j1: int, j2: int, alike: Callable[[int, int, int, int], float]) -> list[tuple[int, int, int, int]]:
    """The words of two different stretches that belong together, one word of a side at a time."""
    best: dict[tuple[int, int], tuple[float, list]] = {}
    for i in range(i2, i1 - 1, -1):
        for j in range(j2, j1 - 1, -1):
            found = max((best[x] for x in ((i + 1, j), (i, j + 1)) if x in best), key=lambda x: x[0], default=(0, []))
            for a, b in ((1, 1), (1, 2), (2, 1), (1, 3), (3, 1)):
                if i + a > i2 or j + b > j2:
                    continue
                worth = (a + b) * alike(i, i + a, j, j + b)
                if worth and best[i + a, j + b][0] + worth > found[0]:
                    found = best[i + a, j + b][0] + worth, [(i, i + a, j, j + b), *best[i + a, j + b][1]]
            best[i, j] = found
    return best[i1, j1][1]


def spelling(text: str, recording: list[Word], said: list[Token]) -> list[dict]:
    """The words of a reading that `text` spells otherwise: `start` and `end` of what was heard, and the
    `words` to write there. Words that were said otherwise stay as they were said."""
    meant = text.split()
    script = tokens([Word(start=i, end=i + 1, text=w) for i, w in enumerate(meant)])
    # Which word a piece belongs to.
    of_text = [int(t.start) for t in script]
    of_said = [next(i for i, w in enumerate(recording) if w.start - 1e-6 <= t.start and t.end <= w.end + 1e-6) for t in said]
    opens = lambda words, i: i == 0 or bool(re.search(r"[.!?…]\W*$", words[i - 1]))
    heard = [w.text for w in recording]

    def is_name(i: int) -> bool:
        core = _core(meant[i])[1]
        return bool(re.search(r"\d", core)) or core[1:] != core[1:].lower() or (core[:1].isupper() and not opens(meant, i))

    def alike(a1: int, a2: int, b1: int, b2: int) -> float:
        return _misheard("".join(t.text for t in script[a1:a2]), "".join(t.text for t in said[b1:b2]), any(is_name(of_text[i]) for i in range(a1, a2)))

    pairs: list[tuple[int, int, int, int]] = []
    for tag, i1, i2, j1, j2 in _blocks([t.text for t in script], [t.text for t in said]):
        if tag == "equal":
            pairs += [(i1 + n, i1 + n + 1, j1 + n, j1 + n + 1) for n in range(i2 - i1) if is_name(of_text[i1 + n])]
        elif tag == "replace" and max(i2 - i1, j2 - j1) <= MAX_DIFFERENT:
            pairs += _paired(i1, i2, j1, j2, alike)

    out = []
    for a1, a2, b1, b2 in pairs:
        words = list(dict.fromkeys(of_text[a1:a2]))
        places = list(dict.fromkeys(of_said[b1:b2]))
        # Only whole words are replaced.
        if sum(w in words for w in of_text) != a2 - a1 or sum(p in places for p in of_said) != b2 - b1:
            continue
        name = any(is_name(i) for i in words)
        new = [_core(meant[i])[1] for i in words]
        before, after = _core(heard[places[0]])[0], _core(heard[places[-1]])[2]
        if opens(heard, places[0]) and new[0] == new[0].lower() and new[0].isalpha() and not name:
            new[0] = new[0][:1].upper() + new[0][1:]
        new[0], new[-1] = before + new[0], new[-1] + after
        if [w.strip() for w in heard[places[0]:places[-1] + 1]] == new:
            continue
        start, end = recording[places[0]].start, recording[places[-1]].end
        step = (end - start) / len(new)
        out.append({"start": start, "end": end, "words": [
            {"start": round(start + n * step, 3), "end": round(start + (n + 1) * step, 3), "text": w} for n, w in enumerate(new)]})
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
