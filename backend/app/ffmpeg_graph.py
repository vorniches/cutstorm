"""Pieces of the ffmpeg filter graph shared by every export path: looping the
picture and sound of a short clip, and mixing the source's sound with the extra
tracks."""
from __future__ import annotations

import functools
import subprocess
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path

from . import frames
from .transcribe import probe, sound_input

ENCODE_AUDIO = ["-c:a", "aac", "-b:a", "192k"]


@dataclass(frozen=True)
class SourceSlice:
    """How to read a part of a file. `sound` is an input of its own: the picture begins with a whole frame,
    the sound exactly where it was asked to. Both are empty when the whole file is used."""
    picture: str = ""
    input: tuple[str, ...] = ()
    sound: tuple[str, ...] = ()
    length: float | None = None

    def end(self, changed: bool) -> list[str]:
        """Output options that end the export. "-shortest" can drop the last frames, so it is only for a length
        that is not known here: that of the whole file, or of a slice that is `changed` by a loop or by cuts."""
        return ["-shortest"] if self.length is None or changed else frames.lasting(self.length)


def source_slice(path: Path, start: float, duration: float | None, fps: Fraction | int) -> SourceSlice:
    """The part from the frame that is on screen at `start`, with as many frames as `timeline.place` counts."""
    if start <= 0 and not duration:
        return SourceSlice()
    # A file without a steady rate keeps its own times, so its part ends by the clock.
    steady = probe(path).fps == fps
    steps = [f"fps={fps}:start_time=0"] if steady else []
    length = None
    if duration:
        count = max(1, round(Fraction(duration) * fps))
        steps.append(f"trim=end_frame={count}" if steady else f"trim=end={max(duration - 0.002, 0.001):.6f}")
        length = float(count / fps) if steady else duration
    at = ["-ss", f"{start:.6f}"] if start > 0 else []
    until = frames.lasting(length) if length else []
    return SourceSlice("".join(f"{step}," for step in steps), (*frames.seek(frames.on_screen(path, start)), "-i", str(path)),
                       (*at, *until, *sound_input(path)), length)


def loop_filters(
    trim_duration: float | None, total_duration: float | None, fps: Fraction | int,
) -> tuple[str, str] | None:
    """Filters (video, audio) that repeat a clip of `trim_duration` until
    `total_duration` is covered. None when the export does not loop."""
    if not trim_duration or trim_duration <= 0 or not total_duration or total_duration <= 0:
        return None
    frames = max(1, int(round(trim_duration * fps)) + 2)
    samples = max(1, int(round(trim_duration * 48000)) + 1024)
    video = (
        f"loop=loop=-1:size={frames}:start=0"
        f",trim=duration={total_duration:.3f}"
        f",setpts=N/FRAME_RATE/TB"
    )
    audio = (
        f"aloop=loop=-1:size={samples}:start=0"
        f",atrim=duration={total_duration:.3f}"
        f",asetpts=N/SR/TB"
    )
    return video, audio


def audio_mix(
    source: int | None,
    source_volume: float,
    extras: list[tuple[Path, float]],
    first_extra: int,
    select_expr: str | None = None,
    loop_audio: str | None = None,
    copy_ok: bool = False,
) -> tuple[str, list[str]]:
    """(filter chain, output options) for the sound of an export.

    `source` is the input number of the source's sound, None when it has none;
    the extra tracks are the inputs from `first_extra` on. With `copy_ok` a
    source sound that nothing changes is passed through without encoding.
    """
    untouched = not extras and not select_expr and not loop_audio and abs(source_volume - 1.0) <= 1e-3
    if source is not None and untouched and copy_ok:
        return "", ["-map", f"{source}:a?", "-c:a", "copy"]

    # apad makes every track outlive the picture, so a short one doesn't end the output.
    lanes: list[tuple[str, str]] = []
    if source is not None:
        steps = [f"aselect='{select_expr}'", "asetpts=N/SR/TB"] if select_expr else []
        steps += [loop_audio] if loop_audio else []
        steps += [f"volume={source_volume:.3f}", "apad"]
        lanes.append((f"[{source}:a]" + ",".join(steps), "[a_src]"))
    for i, (_path, volume) in enumerate(extras):
        lanes.append((f"[{first_extra + i}:a]volume={volume:.3f},apad", f"[a_e{i}]"))

    if not lanes:
        return "", ["-an"]
    if len(lanes) == 1:
        return f"{lanes[0][0]}[a]", ["-map", "[a]", *ENCODE_AUDIO]
    chains = ";".join(chain + label for chain, label in lanes)
    labels = "".join(label for _chain, label in lanes)
    mix = f"{labels}amix=inputs={len(lanes)}:duration=longest:normalize=0[a]"
    return f"{chains};{mix}", ["-map", "[a]", *ENCODE_AUDIO]


@functools.lru_cache(maxsize=1)
def _can_convert_hdr() -> bool:
    filters = subprocess.run(["ffmpeg", "-hide_banner", "-filters"], capture_output=True, text=True).stdout
    return " zscale " in filters and " tonemap " in filters


def to_sdr() -> list[str]:
    """Filters that turn a high dynamic range picture into an ordinary one."""
    if not _can_convert_hdr():
        return []
    return [
        "zscale=t=linear:npl=100", "format=gbrpf32le", "zscale=p=bt709",
        "tonemap=hable:desat=0", "zscale=t=bt709:m=bt709:r=tv", "format=yuv420p",
    ]
