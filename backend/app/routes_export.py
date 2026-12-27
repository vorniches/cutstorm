"""API: rendering a project into an mp4 or a gif."""
from __future__ import annotations

import asyncio
import logging
import subprocess
import time
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import FileResponse

from . import canvas as canvas_mod, export_jobs, renderer, settings, silence, simple_export, ws
from .ffmpeg_graph import to_sdr
from .models import Canvas, ExportRequest, ExportResponse, Segment, Word
from .storage import (
    STATIC_DIR,
    find_extra_audio,
    find_media_file,
    gif_output_path,
    output_path,
    validate_video_id,
)
from .transcribe import ProbeInfo, probe

log = logging.getLogger("cutstorm")
router = APIRouter()


_GIF_PRESETS: dict[str, dict[str, str | int]] = {
    "low":    {"width": 320, "fps": 10, "dither": "none"},
    "medium": {"width": 480, "fps": 15, "dither": "bayer"},
    "high":   {"width": 720, "fps": 20, "dither": "floyd_steinberg"},
}


def _encode_gif(src_mp4: Path, dst_gif: Path, quality: str, job: export_jobs.ExportJob) -> None:
    """Two-pass palette-gen/use ffmpeg conversion from the rendered MP4 to GIF
    (which has no audio). The previous GIF stays until the new one is ready."""
    preset = _GIF_PRESETS.get(quality, _GIF_PRESETS["medium"])
    vf = (
        f"fps={preset['fps']},"
        f"scale={preset['width']}:-1:flags=lanczos,"
        "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither="
        f"{preset['dither']}"
    )
    tmp = dst_gif.with_name(f"{dst_gif.stem}.part.gif")
    cmd = [
        "ffmpeg", "-y", "-nostats", "-loglevel", "error",
        "-i", str(src_mp4),
        "-vf", vf,
        "-an",
        str(tmp),
    ]
    job.raise_if_cancelled()
    try:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        job.track(proc)
        _, err = proc.communicate()
        job.raise_if_cancelled()
        if proc.returncode != 0:
            raise RuntimeError(f"gif encode failed: {err.decode('utf-8', 'replace')[-300:]}")
        tmp.replace(dst_gif)
    finally:
        tmp.unlink(missing_ok=True)


def _clip_segments_to_trim(
    segments: list[Segment], trim_in: float, trim_out: float,
) -> list[Segment]:
    """Drop/clamp segments so their timestamps live in the [0, trim_out-trim_in] range."""
    out_segs: list[Segment] = []
    for s in segments:
        if s.end <= trim_in or s.start >= trim_out:
            continue
        ns = max(s.start, trim_in) - trim_in
        ne = min(s.end, trim_out) - trim_in
        new_words = [
            Word(
                start=max(w.start, trim_in) - trim_in,
                end=min(w.end, trim_out) - trim_in,
                text=w.text,
            )
            for w in (s.words or [])
            if w.end > trim_in and w.start < trim_out
        ]
        if new_words:
            text = " ".join(w.text for w in new_words).strip()
        else:
            text = s.text
        out_segs.append(Segment(start=ns, end=ne, text=text, words=new_words))
    return out_segs


def _active_subtitle_track(req: ExportRequest) -> str:
    # Resolve the active subtitle track. "source" is the source-video
    # transcript; any extra_audio_id present in audio.extras maps onto that
    # extra. An unknown id (e.g. user removed the extra but client still
    # sent its old id) falls back to "source" silently.
    extras_ids = {e.id for e in req.audio.extras}
    if req.subtitle_track == "source" or req.subtitle_track in extras_ids:
        return req.subtitle_track
    if req.subtitle_track:
        log.warning(
            "export.unknown_subtitle_track id=%s — falling back to source",
            req.subtitle_track,
        )
    return "source"


def _find_extras(req: ExportRequest) -> list[tuple[Path, float]]:
    # ---- resolve extras list (multi-track) ----
    # Each entry becomes (Path, volume) for the renderer. Missing files are
    # dropped with a warning; in loop mode the FIRST track is the duration
    # driver, so if it's the missing one we hard-fail (no point rendering a
    # loop without a length).
    resolved_extras: list[tuple[Path, float]] = []
    missing_extra_ids: list[str] = []
    for e in req.audio.extras:
        p = find_extra_audio(e.id)
        if p is None:
            missing_extra_ids.append(e.id)
            continue
        resolved_extras.append((p, e.volume))
    if missing_extra_ids:
        log.warning("export.extras_missing ids=%s", missing_extra_ids)

    if req.trim.loop:
        first_id = req.audio.extras[0].id if req.audio.extras else None
        first_path = (
            resolved_extras[0][0]
            if resolved_extras and (first_id is not None and first_id not in missing_extra_ids)
            else None
        )
        if first_path is None:
            log.warning(
                "export.loop_driver_missing first_id=%s missing=%s — refusing export",
                first_id, missing_extra_ids,
            )
            raise HTTPException(
                status_code=410,
                detail=(
                    "Loop track is missing on the server (file was cleaned "
                    "up). Re-upload the first extra track or turn loop off."
                ),
            )
    return resolved_extras


@dataclass
class ExportPlan:
    """What an export request comes down to once trims, silences, loops and
    missing files are worked out."""
    media: Path
    info: ProbeInfo
    canvas: Canvas
    resolved: canvas_mod.ResolvedCanvas
    segments: list[Segment]
    duration: float
    # Source slice: start, length and whether it is shorter than the source.
    trim_in: float
    clip_duration: float
    edge_trim: bool
    # Kept ranges when silences are cut.
    keeps: list[tuple[float, float]] | None
    extras: list[tuple[Path, float]]
    # Output length in loop mode.
    loop_duration: float | None


def plan_export(req: ExportRequest, media: Path) -> ExportPlan:
    info = probe(media)

    # Audio-only cannot use "source" preset (no aspect to preserve); default to 9:16.
    canvas_cfg = req.canvas
    if info.is_audio_only and canvas_cfg.preset == "source":
        canvas_cfg = canvas_cfg.model_copy(update={"preset": "9:16"})
    resolved = canvas_mod.resolve(canvas_cfg, info.width, info.height)
    if info.hdr:
        fit = resolved.ffmpeg_filter or f"scale={resolved.target_w}:{resolved.target_h}"
        resolved.ffmpeg_filter = ",".join([*to_sdr(), fit])

    # ---- trim in/out edges ----
    trim_in = max(0.0, float(req.trim.in_sec))
    trim_out_raw = float(req.trim.out_sec)
    trim_out = info.duration if trim_out_raw <= 0.0 else min(trim_out_raw, info.duration)
    if trim_in >= trim_out:
        trim_in = 0.0
        trim_out = info.duration
    edge_trim_active = (trim_in > 0.01) or (trim_out < info.duration - 0.01)
    clipped_duration = trim_out - trim_in

    effective_subtitle_track = _active_subtitle_track(req)
    segments_for_render = req.segments
    # Source-track subtitles are tied to the source video timeline and need
    # clipping when the user trimmed in/out. Extra-track subtitles ride the
    # extra-audio timeline as-is and must NOT be clipped.
    if edge_trim_active and effective_subtitle_track == "source":
        segments_for_render = _clip_segments_to_trim(req.segments, trim_in, trim_out)

    keeps: list[tuple[float, float]] | None = None
    new_duration = clipped_duration
    if req.trim_silences:
        keeps = silence.cuts_from_words(
            segments_for_render,
            threshold_sec=req.silence_threshold_sec,
            padding_sec=req.silence_padding_sec,
            total_duration=clipped_duration,
        )
        segments_for_render = silence.retime_segments(segments_for_render, keeps)
        new_duration = silence.kept_duration(keeps)
        log.info(
            "export.trim keeps=%d new_duration=%.2fs (from %.2fs)",
            len(keeps),
            new_duration,
            clipped_duration,
        )

    resolved_extras = _find_extras(req)

    # ---- loop mode (Coub-style): repeat the trimmed slice across the FIRST
    # extra track's full duration. ----
    loop_active = bool(req.trim.loop) and len(resolved_extras) > 0 and not info.is_audio_only
    loop_total_duration: float | None = None
    if loop_active:
        driver_path, _vol = resolved_extras[0]
        try:
            driver_info = probe(driver_path)
            driver_dur = float(driver_info.duration)
        except Exception as exc:
            log.warning("export.loop_probe_failed extra=%s err=%s", driver_path, exc)
            driver_dur = 0.0
        if driver_dur > 0:
            loop_clip_duration = clipped_duration  # short slice
            loop_total_duration = driver_dur
            new_duration = driver_dur
            # Source-track subtitles: stamp copies onto each iteration so each
            # loop displays them. Extra-track subtitles already ride the
            # driver extra-audio timeline and need no expansion.
            if effective_subtitle_track == "source":
                from .loop_segments import expand_loop_segments
                segments_for_render = expand_loop_segments(
                    segments_for_render,
                    trim_in=trim_in,
                    loop_clip_duration=loop_clip_duration,
                    total_duration=loop_total_duration,
                )
            log.info(
                "export.loop active clip=%.2fs total=%.2fs subtitle_track=%s",
                loop_clip_duration, loop_total_duration, effective_subtitle_track,
            )
        else:
            loop_active = False  # bail out, treat as normal export

    log.info(
        "export.render start target=%dx%d audio_only=%s duration=%.2fs trim_edges=(%.2f,%.2f) extras=%d loop=%s",
        resolved.target_w, resolved.target_h, info.is_audio_only, new_duration,
        trim_in, trim_out, len(resolved_extras), loop_active,
    )
    return ExportPlan(
        media=media,
        info=info,
        canvas=canvas_cfg,
        resolved=resolved,
        segments=segments_for_render,
        duration=new_duration,
        trim_in=trim_in,
        clip_duration=clipped_duration,
        edge_trim=edge_trim_active,
        keeps=keeps,
        extras=resolved_extras,
        loop_duration=loop_total_duration if loop_active else None,
    )


def render_plan(
    plan: ExportPlan,
    req: ExportRequest,
    out: Path,
    render_url: str,
    on_progress: Callable[[int], None],
    job: export_jobs.ExportJob,
    watermark: bool,
) -> None:
    """Render the MP4 the cheapest way that gives the requested result. Blocking."""
    loop_active = plan.loop_duration is not None
    select_expr = silence.build_select_expr(plan.keeps) if plan.keeps is not None else None

    has_overlay = any(
        (s.text or "").strip() for s in plan.segments
    )
    trim_active = plan.keeps is not None
    canvas_transform = bool(plan.resolved.ffmpeg_filter)
    audio_mix_active = (
        len(plan.extras) > 0 or abs(req.audio.source_volume - 1.0) > 1e-3
    )

    trim_duration_arg = plan.clip_duration if plan.edge_trim else None

    # Watermark PNG is bundled into the Vite build output, so it lives
    # alongside other static assets after `docker compose up --build`.
    watermark_path = (STATIC_DIR / "watermark.png") if watermark else None
    if watermark_path is not None and not watermark_path.exists():
        log.warning("export.watermark_missing path=%s — exporting without it", watermark_path)
        watermark_path = None
    wm_active = watermark_path is not None

    # In loop mode we always need a filter pass — no stream_copy can repeat
    # frames. Trim_duration_arg here means "the short clip length", not the
    # output length.
    loop_trim_duration_arg = (
        plan.clip_duration if (loop_active and plan.clip_duration > 0) else trim_duration_arg
    )

    fps = plan.info.fps or Fraction(renderer.RENDER_FPS)
    copy_audio = plan.info.audio_codec in simple_export.MP4_AUDIO

    if not has_overlay and not plan.info.is_audio_only:
        if (
            not canvas_transform
            and not trim_active
            and not plan.edge_trim
            and not audio_mix_active
            and not wm_active
            and not loop_active
            and copy_audio
            and plan.info.video_codec in simple_export.MP4_VIDEO
        ):
            log.info("export.path stream_copy")
            try:
                simple_export.run_stream_copy(
                    source=plan.media, out=out, on_progress=on_progress, job=job,
                )
                return
            except RuntimeError as exc:
                log.warning("export.stream_copy fallback filter_only err=%s", exc)
        log.info(
            "export.path filter_only trim_silence=%s edge_trim=%s canvas=%s audio_mix=%s loop=%s",
            trim_active, plan.edge_trim, canvas_transform, audio_mix_active, loop_active,
        )
        simple_export.run_filter_only(
            source=plan.media, out=out,
            canvas_filter=plan.resolved.ffmpeg_filter,
            target_w=plan.resolved.target_w,
            target_h=plan.resolved.target_h,
            select_expr=select_expr,
            on_progress=on_progress,
            trim_in=plan.trim_in,
            trim_duration=loop_trim_duration_arg,
            source_volume=req.audio.source_volume,
            extras=plan.extras,
            watermark_path=watermark_path,
            source_has_audio=plan.info.has_audio,
            loop_total_duration=plan.loop_duration,
            fps=fps,
            copy_audio=copy_audio,
            job=job,
        )
        return
    log.info(
        "export.path renderer has_overlay=%s audio_only=%s loop=%s",
        has_overlay, plan.info.is_audio_only, loop_active,
    )
    renderer.render_export(
        source=plan.media,
        out=out,
        target_w=plan.resolved.target_w,
        target_h=plan.resolved.target_h,
        canvas=plan.canvas,
        canvas_filter=plan.resolved.ffmpeg_filter,
        segments=plan.segments,
        style=req.style,
        position=req.position,
        size=req.size,
        duration=plan.duration,
        is_audio_only=plan.info.is_audio_only,
        select_expr=select_expr,
        on_progress=on_progress,
        fps=fps,
        trim_in=plan.trim_in,
        trim_duration=loop_trim_duration_arg,
        source_volume=req.audio.source_volume,
        extras=plan.extras,
        watermark=wm_active,
        source_has_audio=plan.info.has_audio,
        loop_total_duration=plan.loop_duration,
        copy_audio=copy_audio,
        render_url=render_url,
        job=job,
    )


@router.post("/api/export/{video_id}/cancel")
def cancel_export(video_id: str) -> dict:
    """Stop the running export of this project: its ffmpeg is killed and the
    frame loop ends; the export call answers 409 and leaves no output file."""
    validate_video_id(video_id)
    return {"ok": True, "cancelled": export_jobs.cancel(video_id)}


@router.post("/api/export", response_model=ExportResponse)
async def api_export(
    req: ExportRequest,
    request: Request,
    job_id: str | None = Query(default=None),
    x_job_id: str | None = Header(default=None),
) -> ExportResponse:
    validate_video_id(req.video_id)
    jid = job_id or x_job_id
    t0 = time.perf_counter()
    log.info(
        "export.request video_id=%s mode=%s segments=%d trim_silences=%s trim=(%.2f,%.2f) audio=(src=%.2f,extras=%d) subtitle_track=%s job_id=%s",
        req.video_id,
        req.style.mode,
        len(req.segments),
        req.trim_silences,
        req.trim.in_sec,
        req.trim.out_sec,
        req.audio.source_volume,
        len(req.audio.extras),
        req.subtitle_track,
        jid,
    )
    media = find_media_file(req.video_id)
    if media is None:
        log.warning("export.404 video_id=%s not found on disk", req.video_id)
        raise HTTPException(status_code=404, detail="video not found")

    out = output_path(req.video_id)
    gif = gif_output_path(req.video_id) if req.format == "gif" else None
    render_url = renderer.render_page_url(request.scope.get("server"))
    last_pct = -10

    def on_progress(pct: int) -> None:
        nonlocal last_pct
        if pct >= last_pct + 5 or pct == 100:
            log.info("export.render percent=%d", pct)
            last_pct = pct
        ws.push(jid, {"phase": "encode", "percent": pct, "video_id": req.video_id})

    def render() -> None:
        # The partial file goes before the next render in the queue starts: that
        # one may be writing to the same path.
        try:
            render_plan(plan, req, out, render_url, on_progress, job, watermark)
            if gif is not None:
                # The MP4 stays on disk, so it can still be downloaded.
                log.info("export.gif start video_id=%s quality=%s", req.video_id, req.gif_quality)
                _encode_gif(out, gif, req.gif_quality, job)
        except Exception:
            if job.cancelled:
                out.unlink(missing_ok=True)
            raise

    watermark = settings.watermark()
    # Registered before anything slow, so a cancel always finds it.
    job = export_jobs.begin(req.video_id)
    try:
        plan = await asyncio.to_thread(plan_export, req, media)
        ws.push(jid, {"phase": "encode", "percent": 0, "video_id": req.video_id})
        await asyncio.wrap_future(job.submit(render))
    except HTTPException:
        raise
    except (Exception, asyncio.CancelledError) as exc:
        # A killed ffmpeg can surface as a plain failure before the flag is checked.
        if job.cancelled:
            log.info("export.cancelled video_id=%s", req.video_id)
            raise HTTPException(status_code=409, detail="export cancelled")
        if isinstance(exc, asyncio.CancelledError):
            raise
        log.exception("export.failed video_id=%s err=%s", req.video_id, exc)
        raise HTTPException(status_code=500, detail=f"export failed: {exc}")
    finally:
        export_jobs.end(job)

    final_path = gif or out
    out_size = final_path.stat().st_size if final_path.exists() else 0
    log.info(
        "export.done video_id=%s format=%s out_size=%d (%.1f MB) elapsed=%.1fs",
        req.video_id,
        req.format,
        out_size,
        out_size / 1024 / 1024,
        time.perf_counter() - t0,
    )
    ws.push(jid, {"phase": "encode", "percent": 100, "video_id": req.video_id})

    return ExportResponse(
        video_id=req.video_id,
        output_path=str(final_path),
        output_format=req.format,
        original_duration=plan.info.duration,
        output_duration=plan.duration,
        cuts=plan.keeps,
    )


@router.get("/api/download/{video_id}")
def api_download(video_id: str, format: str = "mp4") -> FileResponse:
    validate_video_id(video_id)
    if format == "gif":
        out = gif_output_path(video_id)
        media_type = "image/gif"
        ext = "gif"
    else:
        out = output_path(video_id)
        media_type = "video/mp4"
        ext = "mp4"
    if not out.exists():
        raise HTTPException(status_code=404, detail="output not found")
    return FileResponse(out, media_type=media_type, filename=f"{video_id}.{ext}")
