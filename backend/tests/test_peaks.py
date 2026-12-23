"""Waveform peaks: the loudest sample of each slice, scaled to the loudest of all."""
from __future__ import annotations

import subprocess
from pathlib import Path

import numpy as np
import pytest

from app import peaks


def _pcm(monkeypatch, samples: list[int]) -> None:
    raw = np.array(samples, dtype="<i2").tobytes()
    monkeypatch.setattr(
        "app.peaks.subprocess.run",
        lambda cmd, **_: subprocess.CompletedProcess(cmd, 0, stdout=raw, stderr=b""),
    )


def test_each_bin_holds_its_loudest_sample(monkeypatch):
    _pcm(monkeypatch, [0, -100, 50, 20, -200, 10, 0, 40])
    assert peaks.compute_peaks(Path("x"), 4) == [0.5, 0.25, 1.0, 0.2]


def test_uneven_slices_cover_every_sample(monkeypatch):
    samples = np.random.default_rng(1).integers(-32768, 32768, 1009).tolist()
    _pcm(monkeypatch, samples)
    n, bins = len(samples), 16
    loud = [max(abs(v) for v in samples[n * i // bins:n * (i + 1) // bins]) for i in range(bins)]
    assert peaks.compute_peaks(Path("x"), bins) == pytest.approx([v / max(loud) for v in loud])


def test_fewer_samples_than_bins(monkeypatch):
    _pcm(monkeypatch, [-32768, 16384])
    assert peaks.compute_peaks(Path("x"), 4) == [1.0, 1.0, 0.5, 0.5]


@pytest.mark.parametrize("samples", [[], [0, 0, 0]])
def test_silence_is_flat(monkeypatch, samples):
    _pcm(monkeypatch, samples)
    assert peaks.compute_peaks(Path("x"), 3) == [0.0, 0.0, 0.0]
