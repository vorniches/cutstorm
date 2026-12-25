"""Fast-path exporters used when the full Chromium-driven renderer isn't needed.

Three-way dispatch lives in `main.api_export`:

- `run_stream_copy` — source as-is: `ffmpeg -c copy`. Near-instant, zero
  re-encode. Chosen when canvas is a no-op, there's no trim, no overlay,
  the input is not audio-only, and its codecs belong in an mp4.
- `run_filter_only` — canvas and/or trim but no overlay text. Still
  re-encodes video, but skips Chromium entirely.
- Full renderer lives in `renderer.render_export` (case C).
"""
from __future__ import annotations

import logging
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path
from typing import Callable, Optional

from .export_jobs import ExportJob
from .ffmpeg_graph import audio_mix, loop_filters
from .transcribe import sound_input
from .video_codec import h264_args

log = logging.getLogger(__name__)

ProgressCb = Callable[[int], None]

# What players and upload sites expect inside an .mp4; anything else (VP9, Opus,
# PCM...) is encoded again. None: there is no such stream, or it is unknown.
MP4_VIDEO = {"h264", "hevc", None}
MP4_AUDIO = {"aac", "mp3", None}


def run_stream_copy(
    source: Path,
    out: Path,
    on_progress: Optional[ProgressCb] = None,
    job: ExportJob | None = None,
) -> None:
    """Case A: canvas=source, no trim, no overlay, not audio-only."""
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y", "-nostats", "-loglevel", "error",
        "-i", str(source),
        "-c", "copy",
        str(out),
    ]
    log.info("simple_export.stream_copy cmd=%s", " ".join(cmd))
    _run(cmd, job)
    if on_progress is not None:
        on_progress(100)


def run_filter_only(
    source: Path,
    out: Path,
    canvas_filter: str,
    target_w: int,
    target_h: int,
    select_expr: str | None,
    on_progress: Optional[ProgressCb] = None,
    trim_in: float = 0.0,
    trim_duration: float | None = None,
    source_volume: float = 1.0,
    extras: list[tuple[Path, float]] | None = None,
    watermark_path: Path | None = None,
    source_has_audio: bool = True,
    loop_total_duration: float | None = None,
    fps: Fraction | int = 30,
    copy_audio: bool = True,
    job: ExportJob | None = None,
) -> None:
    """Case B: canvas transform and/or trim, but no subtitle overlay.

    Re-encodes video through the same encoder settings as the renderer path
    (see `video_codec`) so outputs stay visually consistent.

    Inputs:
        [0:v] / [0:a]   — source video / source audio
        [1:a], [2:a]... — extras (in order)
        [N+1:v]         — watermark PNG (if enabled), N = len(extras)
    """
    extras = list(extras or [])
    out.parent.mkdir(parents=True, exist_ok=True)

    pre = f"select='{select_expr}',setpts=N/FRAME_RATE/TB," if select_expr else ""
    chain_main = canvas_filter if canvas_filter else f"scale={target_w}:{target_h}"

    loop = loop_filters(trim_duration, loop_total_duration, fps)
    loop_video = f",{loop[0]}" if loop else ""

    has_watermark = watermark_path is not None and watermark_path.exists()
    if has_watermark:
        # Watermark is the LAST input, after all extras.
        wm_input_idx = 1 + len(extras)
        wm_w = max(1, int(target_w * 0.16))
        margin_x = max(1, int(target_w * 0.02))
        margin_y = max(1, int(target_h * 0.03))
        video_chain = (
            f"[0:v]{pre}{chain_main}{loop_video}[vbase];"
            f"[{wm_input_idx}:v]scale={wm_w}:-1[wm];"
            f"[vbase][wm]overlay=W-w-{margin_x}:H-h-{margin_y}:shortest=1:repeatlast=0[v]"
        )
    else:
        video_chain = f"[0:v]{pre}{chain_main}{loop_video}[v]"

    audio_chain, audio_args = audio_mix(
        source=0 if source_has_audio else None,
        source_volume=source_volume,
        extras=extras,
        first_extra=1,
        select_expr=select_expr,
        loop_audio=loop[1] if loop else None,
        copy_ok=copy_audio,
    )
    filter_complex = ";".join(filter(None, [video_chain, audio_chain]))

    cmd = ["ffmpeg", "-y", "-nostats", "-loglevel", "error"]
    if trim_in > 0.0:
        cmd += ["-ss", f"{trim_in:.3f}"]
    if trim_duration is not None and trim_duration > 0.0:
        cmd += ["-t", f"{trim_duration:.3f}"]
    cmd += sound_input(source)
    for path, _vol in extras:
        # In loop mode the FIRST extra drives total length, do not cap any
        # extra. In non-loop mode each extra is padded by `apad`, so capping
        # would needlessly truncate them — skip the -t too.
        cmd += sound_input(path)
    if has_watermark:
        cmd += ["-loop", "1", "-i", str(watermark_path)]
    cmd += [
        "-filter_complex", filter_complex,
        "-map", "[v]", *audio_args,
        *h264_args(target_w, target_h, fps),
    ]
    # -shortest keeps output bounded: the watermark loop / aloop chains
    # are infinite, the source video and (in loop mode) the looped video
    # chain are not. Without -shortest the encoder would never reach EOF.
    cmd += ["-shortest", str(out)]
    log.info("simple_export.filter_only cmd=%s", " ".join(cmd))
    _run(cmd, job)
    if on_progress is not None:
        on_progress(100)


def _run(cmd: list[str], job: ExportJob | None = None) -> None:
    stderr_file = tempfile.TemporaryFile(mode="w+b")
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=stderr_file)
        if job is not None:
            job.track(proc)
        rc = proc.wait()
        if job is not None:
            job.raise_if_cancelled()
        stderr_file.seek(0)
        err = stderr_file.read().decode("utf-8", errors="replace")[-3000:]
    finally:
        stderr_file.close()
    if rc != 0:
        raise RuntimeError(f"ffmpeg failed (code {rc}):\n{err}")
