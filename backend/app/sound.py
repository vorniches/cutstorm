"""Sound of long videos: where somebody speaks, music that steps back under it, a cleaned voice, and the
loudness of the whole. The editor plays by the same numbers, so it sounds like the export."""
from __future__ import annotations

import json
import logging
import math
import re
import subprocess
import threading
from pathlib import Path

import numpy as np

from . import storage
from .peaks import SAMPLE_RATE, decode_mono
from .transcribe import sound_input

log = logging.getLogger("cutstorm")

RATE = 48000
Span = tuple[float, float]

# ---------- where the voice is ----------

STEP = 0.02
# Shorter pauses belong to the speech, shorter noises do not.
BREATH = 0.35
SHORTEST = 0.1


def spoken(samples: np.ndarray) -> list[Span]:
    """The parts of a recording in which somebody speaks, by how much they stand out from its quiet parts.
    `samples` are 16 bit, one channel, SAMPLE_RATE."""
    size = round(SAMPLE_RATE * STEP)
    n = len(samples) // size
    if not n:
        return []
    power = np.square(samples[:n * size].reshape(n, size).astype(np.float32) / 32768).mean(axis=1)
    level = 10 * np.log10(power + 1e-10)
    heard = level[level > -75]
    if len(heard) < 5:
        return []
    quiet, loud = np.percentile(heard, [10, 95])
    if loud < -50:
        return []
    # Without quiet parts, all of it counts.
    line = max(loud - 20, min(quiet + 8, (quiet + loud) / 2)) if loud - quiet > 4 else -75
    edges = np.flatnonzero(np.diff(np.concatenate([[0], level > line, [0]])))
    out: list[list[float]] = []
    for a, b in zip(edges[::2] * STEP, edges[1::2] * STEP):
        if out and a - out[-1][1] < BREATH:
            out[-1][1] = b
        else:
            out.append([a, b])
    return [(round(float(a), 3), round(float(b), 3)) for a, b in out if b - a >= SHORTEST]


_locks: dict[str, threading.Lock] = {}
_guard = threading.Lock()


def _once(key: str) -> threading.Lock:
    with _guard:
        return _locks.setdefault(key, threading.Lock())


def _about(path: Path) -> Path:
    return storage.OUTPUTS_DIR / f"sound_{path.stem.removeprefix('extra_')}.json"


def forget(sound_id: str) -> None:
    (storage.OUTPUTS_DIR / f"sound_{sound_id}.json").unlink(missing_ok=True)


def about(path: Path) -> dict:
    """What is known about the sound of a file: `voice`, and `loudness` in LUFS. Found out once. Blocking."""
    from .light import loudness
    kept = _about(path)
    with _once(kept.name):
        try:
            return json.loads(kept.read_text())
        except (OSError, ValueError):
            pass
        found = {"voice": spoken(decode_mono(path)), "loudness": loudness(path)}
        storage.atomic_write_text(kept, json.dumps(found))
        return found


# ---------- pieces for the editor ----------

PIECE = 5
# Compressed sound needs what came before to start cleanly.
EARLIER = 0.25


def decode(path: Path, start: float, seconds: float) -> np.ndarray:
    """48 kHz, two channels, 16 bit. Shorter where the file ends."""
    early = min(EARLIER, start)
    done = subprocess.run(
        ["ffmpeg", "-nostats", "-loglevel", "error", "-nostdin", "-ss", f"{start - early:.6f}", "-t", f"{seconds + early:.6f}", *sound_input(path),
         "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-ar", str(RATE), "-f", "s16le", "-"],
        capture_output=True,
    )
    if done.returncode != 0:
        raise RuntimeError(done.stderr.decode("utf-8", "replace")[-300:] or "no sound")
    data = np.frombuffer(done.stdout[:len(done.stdout) // 4 * 4], np.int16).reshape(-1, 2)
    return data[round(early * RATE):round(early * RATE) + round(seconds * RATE)]


# ---------- music under the voice ----------

# It is down when the first word starts, and takes its time to come back.
DOWN, HOLD, UP = 0.3, 0.4, 0.9


def ducking(voice: list[Span], depth: float) -> list[tuple[float, float]]:
    """The gain of music under a voice, in dB: corners of a line, straight between them, flat outside of them."""
    corners: list[tuple[float, float]] = []
    end = -math.inf
    for a, b in sorted(voice):
        if corners and a <= end:
            end = max(end, b + HOLD)
            continue
        gap = a - end
        if corners and gap < DOWN + UP:
            # It does not get all the way up before the next words.
            corners += [(end, -depth), (end + gap * UP / (DOWN + UP), -depth * (1 - gap / (DOWN + UP))), (a, -depth)]
        else:
            if corners:
                corners += [(end, -depth), (end + UP, 0.0)]
            corners += [(a - DOWN, 0.0), (a, -depth)]
        end = b + HOLD
    return [*corners, (end, -depth), (end + UP, 0.0)] if corners else []


def curve(corners: list[tuple[float, float]], first: int, count: int) -> np.ndarray | None:
    """The line as a factor for each sample, from sample `first` of the output on."""
    if not corners:
        return None
    t = (np.arange(count) + first) / RATE
    return (10 ** (np.interp(t, *zip(*corners)) / 20)).astype(np.float32)[:, None]


def faded(length: float, fade_in: float, fade_out: float) -> Span:
    """Both fades, shortened when there is no room for them."""
    both = fade_in + fade_out
    k = min(1.0, length / both) if both > 0 else 1.0
    return fade_in * k, fade_out * k


# ---------- a cleaner voice ----------

VOICE_LUFS = -16
# afftdn gives everything back 25 ms late.
_LATE = 1200
_CLEAN = (
    f"aresample={RATE},highpass=f=80,apad=pad_len={_LATE},afftdn=nr=10:nf=-45:tn=1,atrim=start_sample={_LATE},asetpts=N/SR/TB,"
    "acompressor=threshold=-20dB:ratio=2.5:attack=8:release=160:makeup=2dB,"
    "deesser=i=0.35:f=0.55,equalizer=f=180:t=q:w=1:g=-1.5,equalizer=f=3200:t=q:w=1.2:g=1.8,equalizer=f=9000:t=h:w=0.7:g=1"
)


def _ffmpeg(*args: object) -> str:
    done = subprocess.run(["ffmpeg", "-y", "-nostats", "-nostdin", *map(str, args)], capture_output=True, text=True, errors="replace")
    if done.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {done.stderr[-500:]}")
    return done.stderr


def _raw(path: Path) -> list[object]:
    return ["-f", "f32le", "-ar", RATE, "-ac", 2, "-i", path] if path.suffix == ".f32" else sound_input(path)


def measure(path: Path) -> tuple[float, float] | None:
    """Loudness in LUFS and true peak in dBFS. None for silence."""
    said = _ffmpeg(*_raw(path), "-map", "0:a:0", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-")
    loud, peak = (re.findall(rf"^\s+{name}:\s+(-?[\d.]+|-inf) {unit}", said, flags=re.M) for name, unit in (("I", "LUFS"), ("Peak", "dBFS")))
    if not loud or not peak or float(loud[-1]) <= -69 or peak[-1] == "-inf":
        return None
    return float(loud[-1]), float(peak[-1])


def clean(src: Path, out: Path) -> None:
    """Rumble and noise out, even in level, sharp sounds softened. As long as before, and in time with it."""
    # What is still heard in the pauses goes down when it is clearly quieter than the speech.
    samples = decode_mono(src).astype(np.float32) / 32768
    size = round(SAMPLE_RATE * STEP)
    n = len(samples) // size
    level = 10 * np.log10(np.square(samples[:n * size].reshape(n, size)).mean(axis=1) + 1e-12)
    level = level[level > -90]
    gate = ""
    if len(level) >= 50:
        quiet, loud = np.percentile(level, [10, 90])
        if loud - quiet >= 18:
            line = 10 ** (min(quiet + 8, loud - 18) / 20)
            gate = f",agate=threshold={line:.6f}:range=0.0316:ratio=3:attack=5:release=250:knee=4:detection=rms"
    part = out.with_name(f".{out.stem}-between.wav")
    try:
        _ffmpeg("-loglevel", "error", *sound_input(src), "-map", "0:a:0", "-af", f"aresample=async=1:first_pts=0,{_CLEAN}{gate}", "-ac", 2, "-ar", RATE, "-c:a", "pcm_f32le", part)
        found = measure(part)
        gain = min(30.0, VOICE_LUFS - found[0]) if found else 0.0
        _ffmpeg("-loglevel", "error", "-i", part, "-af", f"volume={gain:.2f}dB,alimiter=limit=0.8:attack=2:release=60:level=disabled:latency=1", "-c:a", "flac", "-sample_fmt", "s16", "-f", "flac", out)
    finally:
        part.unlink(missing_ok=True)


# ---------- the whole ----------

TRUE_PEAK = -1.0


def master(sound: Path, target: float) -> None:
    """Bring a raw file (32 bit, 48 kHz, two channels) to a loudness, without peaks above -1 dBTP."""
    found = measure(sound)
    if found is None:
        return
    gain, ceiling = target - found[0], TRUE_PEAK - 0.3
    out = sound.with_name("mastered.f32")
    for _ in range(4):
        # Four times the rate, to catch peaks between the samples.
        _ffmpeg("-loglevel", "error", *_raw(sound), "-af",
                f"volume={gain:.3f}dB,aresample={RATE * 4},alimiter=limit={10 ** (ceiling / 20):.5f}:attack=5:release=80:level=disabled:latency=1,aresample={RATE}",
                "-f", "f32le", out)
        now = measure(out)
        if now is None or (abs(now[0] - target) <= 0.2 and now[1] <= TRUE_PEAK + 0.05):
            break
        ceiling -= max(0.0, now[1] - TRUE_PEAK)
        gain += target - now[0]
    log.info("sound.master from=%.1f to=%s", found[0], now)
    size = sound.stat().st_size
    with out.open("r+b") as f:
        f.truncate(size)
    out.replace(sound)
