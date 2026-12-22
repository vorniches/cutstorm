"""overlay_states must say "same" exactly when SubtitleOverlay.tsx draws the same thing."""
from __future__ import annotations

from app.models import Segment, Style, Word
from app.overlay_timing import overlay_states


def _seg(start: float, end: float, *words: tuple[float, str]) -> Segment:
    stops = [w[0] for w in words[1:]] + [end]
    return Segment(
        start=start, end=end, text=" ".join(t for _, t in words),
        words=[Word(start=s, end=e, text=t) for (s, t), e in zip(words, stops)],
    )


def test_no_segments_is_empty_everywhere():
    assert overlay_states([], Style(mode="phrase"), [0.0, 1.0]) == [None, None]


def test_phrase_is_shown_up_to_its_end_and_gone_in_the_pause():
    seg = Segment(start=1.0, end=2.0, text="hi", words=[])
    # The end itself still shows the phrase; the pause right after must not.
    states = overlay_states([seg], Style(mode="phrase"), [0.9, 1.0, 1.5, 2.0, 2.01, 3.0])
    assert states == [None, "hi", "hi", "hi", None, None]


def test_first_of_two_touching_or_overlapping_segments_wins():
    a = Segment(start=0.0, end=2.0, text="a", words=[])
    b = Segment(start=1.5, end=3.0, text="b", words=[])
    assert overlay_states([a, b], Style(mode="phrase"), [1.0, 1.7, 2.0, 2.5]) == ["a", "a", "a", "b"]


def test_karaoke_changes_with_every_word_and_every_chunk():
    seg = _seg(0.0, 4.0, (0.5, "one"), (1.0, "two"), (2.0, "three"))
    states = overlay_states(
        [seg], Style(mode="karaoke", words_per_chunk=2), [0.0, 0.5, 0.9, 1.0, 2.0, 3.9],
    )
    assert states == [
        None,
        (("one", "two"), 0), (("one", "two"), 0), (("one", "two"), 1),
        (("three",), 0), (("three",), 0),
    ]


def test_word_mode_ignores_words_inside_a_chunk():
    seg = _seg(0.0, 4.0, (0.0, "one"), (1.0, "two."), (2.0, "three"))
    states = overlay_states([seg], Style(mode="word", words_per_chunk=3), [0.0, 1.5, 2.0])
    assert states == [("one", "two."), ("one", "two."), ("three",)]


def test_segments_without_word_timings_get_evenly_spread_words():
    seg = Segment(start=0.0, end=2.0, text="one two", words=[])
    states = overlay_states([seg], Style(mode="karaoke", words_per_chunk=2), [0.0, 1.0])
    assert states == [(("one", "two"), 0), (("one", "two"), 1)]


def test_a_repeated_phrase_reuses_the_same_state():
    loop = [Segment(start=s, end=s + 1.0, text="again", words=[]) for s in (0.0, 2.0)]
    states = overlay_states(loop, Style(mode="phrase"), [0.5, 1.5, 2.5])
    assert states[0] == states[2] and states[1] is None
