"""Clips on the output's timeline; the frontend runs the same cases."""
from __future__ import annotations

import json
from fractions import Fraction
from pathlib import Path

import pytest

from app import sound, timeline
from app.models import Segment
from app.projects import Clip, Effect, Fit, Frame, Insert, Output, Project, Track

CASES = json.loads((Path(__file__).parent / "cases" / "timeline_cases.json").read_text())


def _clips(case) -> list[Clip]:
    return [Clip(**c) for c in case["clips"]]


@pytest.mark.parametrize("case", CASES["place"], ids=lambda c: c["name"])
def test_place(case):
    placed = timeline.place(_clips(case), Fraction(*case["fps"]))
    assert [[p.first_frame, p.frames] for p in placed] == case["frames"]


@pytest.mark.parametrize("case", CASES["captions"], ids=lambda c: c["name"])
def test_captions(case):
    transcript = {k: [Segment(**s) for s in v] for k, v in case["transcript"].items()}
    shown = timeline.captions(timeline.place(_clips(case), Fraction(*case["fps"])), lambda m: transcript[m])
    assert len(shown) == len(case["expected"])
    for got, want in zip(shown, case["expected"]):
        assert (got.start, got.end) == pytest.approx((want["start"], want["end"]))
        assert got.text == want["text"]
        assert [w.text for w in got.words] == [w[2] for w in want["words"]]
        assert [t for w in got.words for t in (w.start, w.end)] == pytest.approx([t for w in want["words"] for t in w[:2]])


@pytest.mark.parametrize("case", CASES["framed"], ids=lambda c: c["name"])
def test_framed(case):
    src, target, *rest = case["args"]
    assert timeline.framed(tuple(src), tuple(target), *rest) == pytest.approx(case["rect"], abs=0.01)


@pytest.mark.parametrize("case", CASES["sound"], ids=lambda c: c["name"])
def test_sound(case):
    clips = _clips(case)
    placed = timeline.place(clips, Fraction(*case["fps"]))
    heard = timeline.Pins(clips, placed).tracks([Track(**t) for t in case["tracks"]])
    assert [[h.track.id, h.start, h.end] for h in heard] == [[i, pytest.approx(a), pytest.approx(b)] for i, a, b in case["heard"]]
    out = Output(id="0" * 16, clips=clips, source_volume=case["source_volume"])
    project = Project(id="0" * 16, sources=case["sources"], outputs=[out])
    voice = timeline.voices(placed, heard, project, out, lambda i: case["spoken"].get(i, []))
    assert voice == [tuple(pytest.approx(v) for v in x) for x in case["voice"]]
    corners = sound.ducking(voice, case["depth"])
    assert corners == [tuple(pytest.approx(v) for v in x) for x in case["corners"]]
    for track, want in case["captions"].items():
        got = timeline.track_captions(heard, track, [Segment(**s) for s in case["words"]])
        assert [[s.start, s.end, s.text] for s in got] == [[pytest.approx(a), pytest.approx(b), text] for a, b, text in want]


@pytest.mark.parametrize("case", CASES["region"], ids=lambda c: c["name"])
def test_region(case):
    assert timeline.region(Fit(**case["fit"])) == pytest.approx(case["seen"])


@pytest.mark.parametrize("case", CASES["laid"], ids=lambda c: c["name"])
def test_laid(case):
    src, target, *rest = case["args"]
    assert timeline.laid(tuple(src), tuple(target), *rest) == pytest.approx(case["rect"], abs=0.01)


@pytest.mark.parametrize("together", [False, True], ids=["as they are", "splits put together"])
@pytest.mark.parametrize("case", CASES["pinned"], ids=lambda c: c["name"])
def test_pinned(case, together):
    clips = _clips(case)
    pins = timeline.Pins(clips, timeline.place(timeline.merged(clips) if together else clips, Fraction(*case["fps"])))
    shown = pins.inserts([Insert(**i) for i in case["inserts"]])
    assert [[s.insert.id, s.first_frame, s.frames] for s in shown] == case["frames"]
    heard = pins.effects([Effect(**e) for e in case["effects"]])
    assert [[e.id, pytest.approx(at)] for e, at in heard] == case["starts"]


@pytest.mark.parametrize("case", CASES["camera"], ids=lambda c: c["name"])
def test_camera(case):
    def rect_of(f):
        f = f or Frame()
        return timeline.framed(tuple(case["size"]), tuple(case["target"]), f.mode, f.x, f.y, f.zoom)
    at = timeline.camera(Clip(**case["clip"]), rect_of)
    for t, rect in case["at"]:
        assert at(t) == pytest.approx(rect, abs=0.1), t


@pytest.mark.parametrize("case", CASES["poses"], ids=lambda c: c["name"])
def test_poses(case):
    clips = [Clip(id="a", media_id="a" * 16, in_sec=case["clip"][0], out_sec=case["clip"][1])]
    shown, = timeline.Pins(clips, timeline.place(clips, Fraction(*case["fps"]))).inserts([Insert(**case["insert"])])
    assert [shown.begin, shown.count] == case["span"]
    for n, rect, shade, back in case["at"]:
        got = timeline.pose(shown, tuple(case["rect"]), tuple(case["target"]), n)
        assert got[0] == pytest.approx(rect, abs=0.01), n
        assert got[1:] == pytest.approx((shade, back)), n


def test_a_split_without_a_change_is_no_cut():
    a = Clip(id="a", media_id="a" * 16, in_sec=0, out_sec=2)
    b = Clip(id="b", media_id="a" * 16, in_sec=2, out_sec=4)
    assert [(c.in_sec, c.out_sec) for c in timeline.merged([a, b])] == [(0, 4)]
    assert len(timeline.merged([a, b.model_copy(update={"volume": 0.5})])) == 2
    assert len(timeline.merged([b, a])) == 2
