from __future__ import annotations

from bisect import bisect_left, bisect_right
from typing import Hashable, Optional, Sequence

from .models import Segment, Style, Word
from .sentence_chunks import chunks_by_sentence


def overlay_states(
    segments: Sequence[Segment],
    style: Style,
    times: Sequence[float],
) -> list[Hashable]:
    """What the subtitle overlay shows at each of the (ascending) `times`.

    Two frames with equal states are rendered as the same image, so a caller
    can reuse one screenshot for both. `None` is an empty overlay.

    This mirrors `SubtitleOverlay.tsx`: the first segment with
    start <= t <= end is active, and inside it the latest chunk and word whose
    start is not after t. Keep the two in step.
    """
    states: list[Hashable] = [None] * len(times)
    # Backwards, so that where segments overlap the first one wins.
    for seg in reversed(segments):
        lo, hi = bisect_left(times, seg.start), bisect_right(times, seg.end)
        if lo >= hi:
            continue
        chunks = (
            [] if style.mode == "phrase"
            else chunks_by_sentence(_words_or_synth(seg), max(1, style.words_per_chunk))
        )
        for i in range(lo, hi):
            states[i] = _state_at(seg, chunks, style, times[i])
    return states


def _state_at(seg: Segment, chunks: list[list[Word]], style: Style, t: float) -> Hashable:
    if style.mode == "phrase":
        return seg.text or None
    c = _latest([chunk[0] for chunk in chunks], t)
    if c is None:
        return None
    texts = tuple(w.text for w in chunks[c])
    if style.mode == "word":
        return texts
    return texts, _latest(chunks[c], t)


def _latest(words: Sequence[Word], t: float) -> Optional[int]:
    """Index of the last word before the first one that starts after `t`."""
    active = None
    for i, w in enumerate(words):
        if w.start > t:
            break
        active = i
    return active


def _words_or_synth(seg: Segment) -> list[Word]:
    if seg.words:
        return seg.words
    toks = seg.text.strip().split()
    if not toks:
        return []
    total = max(seg.end - seg.start, 0.01)
    step = total / len(toks)
    return [
        Word(start=seg.start + i * step, end=seg.start + (i + 1) * step, text=t)
        for i, t in enumerate(toks)
    ]
