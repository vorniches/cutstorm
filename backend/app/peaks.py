"""Downsampled waveform peaks computed via ffmpeg.

Extracts mono s16le PCM from any input (video or audio) at 8 kHz, then
reduces to `bins` peak values in [0, 1]. Memory footprint is ~16 KB per
second of source, so a 2-hour podcast fits well under 120 MB — fine for
a one-shot compute cached per id.

Used by GET /api/peaks/{id} to draw the waveform strips under the preview.
"""
from __future__ import annotations

import logging
import subprocess
from pathlib import Path

import numpy as np

from .transcribe import sound_input

log = logging.getLogger(__name__)

SAMPLE_RATE = 8000


def decode_mono(source: Path) -> np.ndarray:
    """The sound of a file from its very start: one channel, SAMPLE_RATE, 16 bit."""
    cmd = [
        "ffmpeg",
        "-v", "error", "-nostdin",
        *sound_input(source),
        "-vn",
        "-af", "aresample=async=1:first_pts=0",
        "-ac", "1",
        "-ar", str(SAMPLE_RATE),
        "-f", "s16le",
        "-",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(
            f"ffmpeg peaks exit={proc.returncode}: {proc.stderr.decode('utf-8', 'replace')[-300:]}"
        )
    return np.frombuffer(proc.stdout, dtype="<i2")


def compute_peaks(source: Path, bins: int) -> list[float]:
    """Return `bins` peak magnitudes in [0, 1] from the source's audio track."""
    if bins <= 0:
        return []
    pcm = np.abs(decode_mono(source).astype(np.int32))
    if len(pcm) == 0:
        return [0.0] * bins
    # Each bin starts at its share of the samples and ends where the next one starts.
    peaks = np.maximum.reduceat(pcm, len(pcm) * np.arange(bins, dtype=np.int64) // bins)
    loudest = int(peaks.max())
    if loudest == 0:
        return [0.0] * bins
    return (peaks / loudest).tolist()
