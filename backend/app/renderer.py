"""Pixel-accurate export: render subtitle overlay frames in headless Chromium,
combine with source video/audio via ffmpeg.

Replaces the old libass-based burn for the goal of preview = export parity.
"""
from __future__ import annotations

import asyncio
import logging
import os
import shlex
import subprocess
import tempfile
from fractions import Fraction
from pathlib import Path
from typing import Callable, Hashable, Optional

from playwright.async_api import async_playwright

from .canvas import hex_to_ffmpeg_color
from . import phones
from .export_jobs import ExportJob
from .ffmpeg_graph import audio_mix, loop_filters, source_slice
from .models import Canvas, Position, Segment, Size, Style
from .overlay_timing import overlay_states
from .transcribe import sound_input
from .video_codec import h264_args

log = logging.getLogger(__name__)

ProgressCb = Callable[[int], None]

# Overlay rate when the source has no steady rate to follow (audio-only, variable frame rate).
RENDER_FPS = 60
# Screenshots kept for reuse; a full-HD overlay PNG is tens of kilobytes.
MAX_CACHED_SHOTS = 512


def render_page_url(server: tuple[str, int | None] | None = None) -> str:
    """The page Chromium photographs the overlay from: this same server, on the
    port the export request came in on, unless RENDER_URL says otherwise."""
    port = (server[1] if server else None) or 8000
    return os.environ.get("RENDER_URL") or f"http://127.0.0.1:{port}/?render=1"


def build_render_state(
    segments: list[Segment],
    style: Style,
    position: Position,
    size: Size,
    canvas: Canvas,
    target_w: int,
    target_h: int,
    duration: float,
    is_audio_only: bool,
    watermark: bool = False,
) -> dict:
    return {
        "dims": {"w": target_w, "h": target_h},
        "segments": [s.model_dump() for s in segments],
        "style": style.model_dump(),
        "position": position.model_dump(),
        "size": size.model_dump(),
        "canvas": canvas.model_dump(),
        "duration": duration,
        "videoW": target_w,
        "videoH": target_h,
        "isAudioOnly": is_audio_only,
        "watermark": watermark,
    }


async def _capture_frames(
    state: dict,
    target_w: int,
    target_h: int,
    duration: float,
    fps: Fraction,
    segments: list[Segment],
    style: Style,
    on_frame: Callable[[bytes], None],
    on_progress: Optional[ProgressCb] = None,
    render_url: str | None = None,
) -> int:
    """Drive headless Chromium, yield PNG bytes per frame via on_frame.

    The overlay only changes when the active phrase or word does, so each
    distinct state (see `overlay_states`) is photographed once, at the time of
    a frame that shows it, and the same bytes are sent for every such frame.
    """
    total_frames = max(1, int(round(duration * fps)))
    last_pct = -10
    times = [float(i / fps) for i in range(total_frames)]
    states = overlay_states(segments, style, times)

    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=["--no-sandbox"])
        context = await browser.new_context(
            viewport={"width": target_w, "height": target_h},
            device_scale_factor=1,
            extra_http_headers={phones.RENDER_HEADER: phones.render_key},
        )
        page = await context.new_page()
        await page.goto(render_url or render_page_url(), wait_until="networkidle")
        await page.evaluate(
            "(s) => { window.__setRenderState(s); }",
            state,
        )
        await page.wait_for_selector('[data-testid="render-canvas"]')
        # Give fonts a beat to load (fontsource uses @font-face).
        await page.evaluate("() => document.fonts.ready")

        shots: dict[Hashable, bytes] = {}
        renders = 0
        for i, (t, state_key) in enumerate(zip(times, states)):
            png = shots.get(state_key)
            if png is None:
                await page.evaluate(f"window.__setFrameTime({t})")
                await page.wait_for_function(
                    "() => window.__renderReady === true",
                    timeout=5000,
                )
                png = await page.screenshot(
                    omit_background=True,
                    type="png",
                    full_page=False,
                    animations="disabled",
                )
                if len(shots) >= MAX_CACHED_SHOTS:
                    shots.clear()
                shots[state_key] = png
                renders += 1

            on_frame(png)
            if on_progress is not None:
                pct = int(i / total_frames * 100)
                if pct >= last_pct + 5:
                    on_progress(min(99, pct))
                    last_pct = pct
        log.info(
            "renderer.capture renders=%d reuses=%d total_frames=%d fps=%s",
            renders, total_frames - renders, total_frames, fps,
        )
        await browser.close()
    return total_frames


def _ffmpeg_cmd_video(
    source: Path,
    out: Path,
    target_w: int,
    target_h: int,
    fps: Fraction,
    canvas_filter: str,
    select_expr: str | None,
    trim_in: float = 0.0,
    trim_duration: float | None = None,
    source_volume: float = 1.0,
    extras: list[tuple[Path, float]] | None = None,
    source_has_audio: bool = True,
    loop_total_duration: float | None = None,
    copy_audio: bool = True,
) -> list[str]:
    """Build ffmpeg for: source video → scale/crop + overlay PNG stream + audio.

    `extras` is a list of (file_path, volume) for every extra audio track
    the user attached. Empty list = no extras. The first entry, if loop is
    active, drives the total duration via aloop/atrim.

    `loop_total_duration` (Coub mode): when set together with `trim_duration`,
    the trimmed source slice is repeated to cover this total duration via the
    `loop` / `aloop` filters. Caller is responsible for sizing the overlay
    PNG stream to match `loop_total_duration` (i.e. PNG-frames captured at
    `total_duration * fps`).
    """
    extras = list(extras or [])
    part = source_slice(source, trim_in, trim_duration, fps)
    pre = part.picture
    pre += f"select='{select_expr}',setpts=N/FRAME_RATE/TB," if select_expr else ""
    loop = loop_filters(trim_duration, loop_total_duration, fps)
    fit = canvas_filter or f"scale={target_w}:{target_h}"
    chain = f"[0:v]{pre}{fit}{',' + loop[0] if loop else ''}[bg]"

    # Inputs: 0 the source, 1 the overlay PNG stream, then the extras in order,
    # and the source again for its sound when only a part of it is used.
    audio_chain, audio_args = audio_mix(
        source=None if not source_has_audio else 2 + len(extras) if part.sound else 0,
        source_volume=source_volume,
        extras=extras,
        first_extra=2,
        select_expr=select_expr,
        loop_audio=loop[1] if loop else None,
        copy_ok=copy_audio,
    )

    filter_complex = ";".join(filter(None, [chain, "[bg][1:v]overlay=format=auto[v]", audio_chain]))

    cmd = ["ffmpeg", "-y", "-nostats", "-loglevel", "error"]
    cmd += part.input if part.sound else sound_input(source)
    cmd += [
        "-f", "image2pipe",
        "-framerate", str(fps),
        "-i", "pipe:0",
    ]
    for path, _vol in extras:
        # In loop mode the FIRST extra drives total length and must NOT be
        # capped at trim_duration. The rest also stay uncapped — they're
        # padded by `apad` so a short tail is fine; capping early would
        # truncate them prematurely under non-loop mode too.
        if loop is None and trim_duration is not None and trim_duration > 0.0:
            cmd += ["-t", f"{trim_duration:.6f}"]
        cmd += sound_input(path)
    if source_has_audio:
        cmd += part.sound
    cmd += [
        "-filter_complex", filter_complex,
        "-map", "[v]",
        *h264_args(target_w, target_h, fps),
        *audio_args,
        *part.end(changed=bool(loop or select_expr)),
        str(out),
    ]
    return cmd


def _ffmpeg_cmd_audio_only(
    audio: Path,
    out: Path,
    target_w: int,
    target_h: int,
    fps: Fraction,
    bg_color: str,
    duration: float,
    select_expr: str | None,
    trim_in: float = 0.0,
    trim_duration: float | None = None,
    source_volume: float = 1.0,
    extras: list[tuple[Path, float]] | None = None,
) -> list[str]:
    """Build ffmpeg for: synthetic color bg + audio + overlay PNG stream.

    Inputs:
      [0:v] — lavfi color background
      [1:a] — source audio (the audio-only file the user uploaded)
      [2:v] — image2pipe (overlay PNGs)
      [3:a], [4:a], ... — extras
    """
    extras = list(extras or [])
    ff_color = hex_to_ffmpeg_color(bg_color)
    color_input = f"color=c={ff_color}:s={target_w}x{target_h}:r={fps}:d={duration:.3f}"

    audio_chain, audio_args = audio_mix(
        source=1, source_volume=source_volume, extras=extras, first_extra=3, select_expr=select_expr,
    )

    filter_complex = f"[0:v][2:v]overlay=format=auto[v];{audio_chain}"

    cmd = ["ffmpeg", "-y", "-nostats", "-loglevel", "error",
           "-f", "lavfi", "-i", color_input]
    if trim_in > 0.0:
        cmd += ["-ss", f"{trim_in:.6f}"]
    if trim_duration is not None and trim_duration > 0.0:
        cmd += ["-t", f"{trim_duration:.6f}"]
    cmd += [*sound_input(audio),
            "-f", "image2pipe",
            "-framerate", str(fps),
            "-i", "pipe:0"]
    for path, _vol in extras:
        if trim_duration is not None and trim_duration > 0.0:
            cmd += ["-t", f"{trim_duration:.6f}"]
        cmd += sound_input(path)
    cmd += [
        "-filter_complex", filter_complex,
        "-map", "[v]",
        *h264_args(target_w, target_h, fps),
        *audio_args,
        "-shortest",
        str(out),
    ]
    return cmd


def render_export(
    source: Path,
    out: Path,
    target_w: int,
    target_h: int,
    canvas: Canvas,
    canvas_filter: str,
    segments: list[Segment],
    style: Style,
    position: Position,
    size: Size,
    duration: float,
    is_audio_only: bool,
    select_expr: str | None = None,
    on_progress: Optional[ProgressCb] = None,
    fps: Fraction = Fraction(RENDER_FPS),
    trim_in: float = 0.0,
    trim_duration: float | None = None,
    source_volume: float = 1.0,
    extras: list[tuple[Path, float]] | None = None,
    watermark: bool = False,
    source_has_audio: bool = True,
    loop_total_duration: float | None = None,
    copy_audio: bool = True,
    render_url: str | None = None,
    job: ExportJob | None = None,
) -> None:
    """Synchronous entry. Runs Playwright frame capture + ffmpeg pipe.

    `copy_audio`: the source's sound may go into the mp4 as it is.
    `render_url`: the overlay page, see `render_page_url`.
    `job` (optional) lets the export be cancelled: ffmpeg is tracked by it and
    the frame loop stops with `ExportCancelled` once it is cancelled.

    Intended to be called via asyncio.to_thread from async FastAPI handler.
    """
    out.parent.mkdir(parents=True, exist_ok=True)
    state = build_render_state(
        segments, style, position, size, canvas,
        target_w, target_h, duration, is_audio_only,
        watermark=watermark,
    )

    if is_audio_only:
        cmd = _ffmpeg_cmd_audio_only(
            audio=source, out=out,
            target_w=target_w, target_h=target_h, fps=fps,
            bg_color=canvas.bg_color, duration=duration,
            select_expr=select_expr,
            trim_in=trim_in, trim_duration=trim_duration,
            source_volume=source_volume,
            extras=extras,
        )
    else:
        cmd = _ffmpeg_cmd_video(
            source=source, out=out,
            target_w=target_w, target_h=target_h, fps=fps,
            canvas_filter=canvas_filter,
            select_expr=select_expr,
            trim_in=trim_in, trim_duration=trim_duration,
            source_volume=source_volume,
            extras=extras,
            source_has_audio=source_has_audio,
            loop_total_duration=loop_total_duration,
            copy_audio=copy_audio,
        )
    log.info("renderer.ffmpeg cmd=%s", shlex.join(cmd))

    run_with_overlay(
        cmd, state, fps=fps, segments=segments, style=style,
        on_progress=on_progress, render_url=render_url, job=job,
    )


def run_with_overlay(
    cmd: list[str],
    state: dict,
    fps: Fraction,
    segments: list[Segment],
    style: Style,
    on_progress: Optional[ProgressCb] = None,
    render_url: str | None = None,
    job: ExportJob | None = None,
    pass_fds: tuple[int, ...] = (),
) -> None:
    """Run ffmpeg with the subtitle overlay of `state` on its stdin. Blocking.

    `pass_fds` are further pipes the command reads; this process's copies are
    closed once ffmpeg has them."""
    # stderr → tempfile (not PIPE) so ffmpeg's output doesn't deadlock us
    # when the OS pipe buffer fills up. We read it at the end for diagnostics.
    stderr_file = tempfile.TemporaryFile(mode="w+b")
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=stderr_file,
        pass_fds=pass_fds,
    )
    for fd in pass_fds:
        os.close(fd)
    assert proc.stdin is not None
    if job is not None:
        job.track(proc)

    frames_written = {"n": 0}
    pipe_closed = {"v": False}

    def on_frame(png: bytes) -> None:
        # Once ffmpeg has closed its stdin (e.g. it hit -shortest because
        # one of the audio streams was shorter than the video), every further
        # write raises BrokenPipeError. That's not a render failure — the
        # encoder finished cleanly with whatever frames we already piped.
        # Mark the pipe as closed and drop subsequent frames silently;
        # `_capture_frames` reads the flag (via `pipe_closed`) and stops the
        # Chromium loop early so we don't spend extra seconds rendering PNGs
        # that go nowhere.
        if job is not None:
            job.raise_if_cancelled()
        if pipe_closed["v"]:
            return
        try:
            proc.stdin.write(png)
            frames_written["n"] += 1
        except (BrokenPipeError, ValueError):
            pipe_closed["v"] = True

    async def _drive() -> int:
        return await _capture_frames(
            state=state,
            target_w=state["dims"]["w"],
            target_h=state["dims"]["h"],
            duration=state["duration"],
            fps=fps,
            segments=segments,
            style=style,
            on_frame=on_frame,
            on_progress=on_progress,
            render_url=render_url,
        )

    err_tail = ""
    try:
        total = asyncio.run(_drive())
        try:
            proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass
        log.info(
            "renderer.frames piped=%d total=%d pipe_closed_early=%s — waiting for ffmpeg mux",
            frames_written["n"], total, pipe_closed["v"],
        )
        proc.wait()
        log.info("renderer.ffmpeg exit=%d", proc.returncode)
        if job is not None:
            job.raise_if_cancelled()
    except Exception:
        try:
            proc.kill()
            proc.wait(timeout=5)
        except Exception:
            pass
        raise
    finally:
        stderr_file.seek(0)
        err_tail = stderr_file.read().decode("utf-8", errors="replace")[-3000:]
        stderr_file.close()

    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed (code {proc.returncode}):\n{err_tail}")
    if on_progress is not None:
        on_progress(100)
