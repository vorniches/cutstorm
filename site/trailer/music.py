"""The music of the trailer: a breakbeat with an acid line, 140 beats a minute, made here from nothing.

python music.py out.wav
"""
import json
import sys
from pathlib import Path

import numpy as np
from numba import njit
from scipy.io import wavfile
from scipy.signal import butter, sosfilt

SR = 48000
BEAT = 60 / 140
STEP = BEAT / 4
BARS = 20
N = int(SR * (BARS * 4 * BEAT + 0.6))
rng = np.random.default_rng(303)


def filt(x, kind, freq, order=2):
    return sosfilt(butter(order, freq, kind, fs=SR, output="sos"), x)


def env(n, decay):
    return np.exp(-np.arange(n) / SR / decay)


def kick():
    n = int(SR * 0.34)
    t = np.arange(n) / SR
    f = 46 + 190 * np.exp(-t / 0.022) + 40 * np.exp(-t / 0.09)
    body = np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, 0.13)
    click = filt(rng.standard_normal(n), "high", 2500) * env(n, 0.004) * 0.5
    return np.tanh((body * 1.7 + click) * 1.6) * 0.95


def snare(length=0.26):
    n = int(SR * length)
    t = np.arange(n) / SR
    tone = (np.sin(2 * np.pi * 188 * t) + 0.7 * np.sin(2 * np.pi * 331 * t)) * env(n, 0.05)
    noise = filt(rng.standard_normal(n), "band", [900, 9500]) * env(n, 0.075)
    return np.tanh((tone * 0.8 + noise * 1.5) * 1.5) * 0.75


def hat(decay):
    n = int(SR * min(0.4, decay * 6))
    t = np.arange(n) / SR
    metal = sum(np.sign(np.sin(2 * np.pi * f * t)) for f in (3210, 4270, 5405, 6550, 8110, 9730)) / 6
    return filt(metal * 0.6 + rng.standard_normal(n) * 0.5, "high", 7000) * env(n, decay)


def crash():
    n = int(SR * 2.6)
    return filt(rng.standard_normal(n), "band", [2600, 15000]) * env(n, 0.65) * 0.55


@njit(cache=True)
def ladder(x, cutoff, reso, sr):
    out = np.zeros_like(x)
    s0 = s1 = s2 = s3 = 0.0
    for i in range(len(x)):
        g = 1 - np.exp(-2 * np.pi * min(cutoff[i], sr * 0.4) / (2 * sr))
        for _ in range(2):
            u = np.tanh(x[i] * 1.3 - reso[i] * s3)
            s0 += g * (u - s0)
            s1 += g * (s0 - s1)
            s2 += g * (s1 - s2)
            s3 += g * (s2 - s3)
        out[i] = s3
    return out


# One bar and its answer: (note above E1 or None, accent, slide into the next).
RIFF = [
    [(0, 1, 0), (0, 0, 0), (12, 1, 1), (0, 0, 0), (None, 0, 0), (0, 0, 0), (3, 1, 1), (5, 0, 0),
     (0, 1, 0), (None, 0, 0), (12, 0, 1), (15, 1, 0), (0, 0, 0), (0, 0, 0), (10, 1, 1), (7, 0, 0)],
    [(0, 1, 0), (0, 0, 0), (12, 1, 1), (0, 0, 0), (None, 0, 0), (0, 0, 0), (3, 1, 1), (5, 0, 0),
     (0, 1, 0), (12, 0, 1), (24, 1, 1), (22, 0, 0), (12, 1, 0), (10, 0, 1), (6, 1, 1), (5, 0, 0)],
]
# How open the filter is at the beginning of each bar, and how loud the line.
OPEN = [180, 260, 420, 700, 520, 900, 1500, 1700, 1300, 1700, 2100, 2600, 2300, 3200, 700, 1000, 260, 260, 2600, 1500, 200]
LOUD = [.42, .5, .62, .75, .6, .7, 1, 1, .9, .9, 1, 1, 1, 1, 0, 0, .0, .0, .95, .6]


def acid():
    freq, amp, cut, res = (np.zeros(N) for _ in range(4))
    f = 41.2
    s = int(STEP * SR)
    for bar in range(BARS):
        for i, (note, accent, slide) in enumerate(RIFF[bar % 2]):
            a = int(round((bar * 16 + i) * STEP * SR))
            t = np.arange(s) / SR
            where = slice(a, a + s)
            base = OPEN[bar] + (OPEN[bar + 1] - OPEN[bar]) * i / 16
            to = 41.2 * 2 ** ((note or 0) / 12)
            came = bar * 16 + i > 0 and RIFF[bar % 2][i - 1][2] and i > 0
            freq[where] = to + (f - to) * np.exp(-t / 0.018) if came else to
            f = to
            if note is None:
                continue
            gate = np.ones(s) if slide else np.clip((0.72 * STEP - t) / 0.006, 0, 1)
            amp[where] = gate * (1.0 if accent else 0.72) * LOUD[bar]
            cut[where] = 120 + base * (0.35 + (2.0 if accent else 1.0) * np.exp(-t / (0.055 if accent else 0.09)))
            res[where] = 3.75 if accent else 3.35
    amp = filt(amp, "low", 220, 1)
    cut = np.clip(filt(np.where(cut == 0, 150, cut), "low", 160, 1), 60, 14000)
    phase = np.cumsum(freq) / SR
    saw = 2 * (phase % 1) - 1
    x = ladder(saw * 0.8, cut, res + (res == 0) * 3, float(SR))
    return np.tanh(x * amp * 3.6) * 0.8


def put(mix, sound, step, gain=1.0):
    a = int(round(step * STEP * SR))
    b = min(N, a + len(sound))
    if a < N:
        mix[a:b] += sound[: b - a] * gain


def key(n=1900):
    return filt(rng.standard_normal(n), "band", [1400, 7000]) * env(n, 0.006) + np.sin(2 * np.pi * 210 * np.arange(n) / SR) * env(n, 0.01) * 0.5


def typing(mix):
    """A key for every letter that page.html types."""
    words = json.loads((Path(__file__).parent / "trailer.json").read_text())
    for text, start in ((words["ask"], 0.12), (words["mark"], 16 * 4 * BEAT + 0.1)):
        for i, letter in enumerate(text):
            put(mix, key(), (start + (i + 1) / words["speed"]) / STEP, (0.35 if letter == " " else 0.6) * rng.uniform(0.7, 1.1))


def main(out):
    drums, hats, extra, sub = (np.zeros(N) for _ in range(4))
    K, S, G, H, O, C = kick(), snare(), snare(0.09), hat(0.018), hat(0.11), crash()
    broken = [([0, 3, 10], [4, 12], [7, 9, 15]), ([0, 6, 10, 11], [4, 12], [2, 9, 14])]
    for bar in range(BARS):
        at = bar * 16
        if bar < 2:
            for i in (2, 6, 10, 14):
                put(hats, H, at + i, 0.35)
        elif bar < 6:
            if bar < 5:
                for i in (0, 4, 8, 12):
                    put(drums, K, at + i, 0.8)
            else:  # The roll before the drop, and a beat of nothing.
                for i in (0, 2, 4, 6):
                    put(drums, K, at + i, 0.8)
                for i in np.arange(4, 12, 0.5):
                    put(drums, G, at + i, 0.15 + 0.5 * (i - 4) / 8)
            for i in range(0, 16 if bar < 5 else 12, 2):
                put(hats, H, at + i, 0.5)
        elif bar < 14 or bar == 18:
            kicks, snares, ghosts = broken[bar % 2]
            for i in kicks:
                put(drums, K, at + i)
            for i in snares:
                put(drums, S, at + i)
            for i in ghosts:
                put(drums, G, at + i, 0.28)
            for i in range(16):
                put(hats, H, at + i, 0.75 if i % 4 == 2 else 0.38)
            for i in (2, 10) if bar < 12 else (2, 6, 10, 14):
                put(hats, O, at + i, 0.55)
            if bar in (11, 13):
                for i in (12, 13, 14, 14.5, 15, 15.5):
                    put(drums, G, at + i, 0.7)
        elif bar < 16:  # Four words, each on a blow.
            for i in (0, 8):
                put(drums, K, at + i, 1.1)
                put(drums, S, at + i, 0.8)
                put(extra, C, at + i, 0.35)
                n = int(SR * 0.75)
                put(sub, np.tanh(np.sin(2 * np.pi * 41.2 * np.arange(n) / SR) * 2.2) * env(n, 0.3), at + i, 0.7)
        elif bar == 17:
            for i in (12, 13, 14, 14.5, 15, 15.5):
                put(drums, G, at + i, 0.35 + 0.08 * (i - 12))
    for bar, gain in ((2, .5), (6, 1), (10, .7), (12, .8), (18, 1.1)):
        put(extra, C, bar * 16, gain)
    for bar in (6, 7, 8, 9, 10, 11, 12, 13, 18):
        n = int(SR * STEP * 3)
        for i in broken[bar % 2][0]:
            put(sub, np.sin(2 * np.pi * 41.2 * np.arange(n) / SR) * env(n, 0.16), bar * 16 + i, 0.5)
    # Noise that rises into the drop and into the end.
    for start, length in ((5 * 16 - 4, 16), (17 * 16, 16)):
        n = int(length * STEP * SR)
        rise = np.linspace(0, 1, n)
        put(extra, filt(rng.standard_normal(n), "band", [1500, 9000]) * rise ** 2.5 * 0.5, start)
    keys = np.zeros(N)
    typing(keys)
    line = acid()
    # Everything steps back for the kick.
    pump = np.ones(N)
    hit = np.abs(filt(np.abs(drums), "low", 14, 1))
    pump -= np.clip(hit * 1.5, 0, 0.5)
    wide = np.roll(line, int(SR * 0.011)) * 0.35
    echo = np.zeros(N)
    d = int(3 * STEP * SR)
    for k in range(1, 5):
        echo[d * k:] += filt(line, "band", [500, 4500])[: N - d * k] * 0.33 ** k
    tail = np.ones(N)
    a, b = int(19 * 16 * STEP * SR), N
    tail[a:b] = np.linspace(1, 0, b - a) ** 1.6
    if "--levels" in sys.argv:
        a, b = int(8 * 16 * STEP * SR), int(10 * 16 * STEP * SR)
        for name, part in (("drums", drums * 0.62), ("hats", hats * 0.3), ("bass", sub * 0.5), ("acid", line * 1.25 * pump)):
            print(name, round(20 * np.log10(np.sqrt((part[a:b] ** 2).mean()) + 1e-9), 1), "dB")
    mid = drums * 0.62 + hats * 0.3 + sub * 0.5 + extra * 0.45 + line * 1.25 * pump + keys * 0.5
    side = (wide - line * 0.12) * 0.4 * pump + echo * 0.18 + np.roll(hats, 420) * 0.07
    left, right = (mid + side) * tail, (mid - side + echo * 0.1) * tail
    stereo = np.tanh(np.stack([left, right], 1) * 1.15)
    stereo *= 0.89 / np.abs(stereo).max()
    wavfile.write(out, SR, (stereo * 32767).astype(np.int16))


main(sys.argv[1])
