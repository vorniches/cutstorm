"""Rendering an output made of clips.

The picture: each clip is decoded by its own ffmpeg, one after another, straight
into the size and frame rate of the output, and the raw frames go through a pipe
to the ffmpeg that encodes. So a hundred clips need no more memory than one, and
every clip has exactly the frames `timeline.place` gave it.

Inserts are laid onto the raw frames on their way through the pipe.

The sound is put together beforehand, sample by sample, from the same places.
"""
from __future__ import annotations

import logging
import os
import subprocess
import tempfile
import threading
from fractions import Fraction
from pathlib import Path
from typing import Callable

import numpy as np

from . import canvas as canvas_mod, frames, renderer, sound, timeline
from .canvas import hex_to_ffmpeg_color
from .export_jobs import ExportJob
from .ffmpeg_graph import audio_mix, to_sdr
from .inserts import InsertLayer, fit_steps
from .models import Canvas, Segment
from .moving import moving_steps
from .projects import Clip, Effect, Fit, Frame, Output, Project, Track
from .storage import find_export_file, find_extra_audio
from .timeline import Heard, Placed, Shown
from .transcribe import ProbeInfo, probe, sound_input
from .video_codec import h264_args

log = logging.getLogger("cutstorm")

RATE = 48000
# A sound that starts or stops abruptly at a cut clicks.
FADE = int(RATE * 0.005)
ANCHORS = {"left": (0.0, 50.0), "right": (100.0, 50.0), "top": (50.0, 0.0), "bottom": (50.0, 100.0)}


class MissingMedia(Exception):
    """A file of the project is no longer on the server."""


def target_size(canvas: Canvas, first: ProbeInfo) -> tuple[int, int]:
    resolved = canvas_mod.resolve(canvas, first.width, first.height)
    return resolved.target_w, resolved.target_h


def output_fps(infos: list[ProbeInfo]) -> Fraction:
    rates = [i.fps or Fraction(renderer.RENDER_FPS) for i in infos if not i.is_audio_only]
    return max(rates, default=Fraction(30))


def _still_rect(canvas: Canvas, size: tuple[int, int], target: tuple[int, int], frame: Frame | None) -> timeline.Rect:
    """Where all of the source picture lies in the output when the frame does not move."""
    w, h = size
    if frame is not None:
        return timeline.framed(size, target, frame.mode, frame.x, frame.y, frame.zoom)
    if canvas.mode == "custom":
        c = canvas.custom
        left, top, cw, _ = timeline.framed((w * c.w_pct / 100, h * c.h_pct / 100), target, "fit", 50, 50, 1)
        k = cw / (w * c.w_pct / 100)
        return left - w * c.x_pct / 100 * k, top - h * c.y_pct / 100 * k, w * k, h * k
    # Without a frame of its own a wide picture is cropped and a narrow one gets bars.
    wide = w * target[1] > h * target[0]
    x, y = ANCHORS.get(canvas.crop_anchor, (50.0, 50.0)) if wide else (50.0, 50.0)
    return timeline.framed(size, target, "fill" if wide else "fit", x, y, 1)


def fit_filter(fit: Fit | None, size: tuple[int, int], background: str) -> tuple[list[str], tuple[int, int]]:
    """Filters that leave the part of a picture that stands for the whole of it, and its size."""
    if fit is None or fit == Fit():
        return [], size
    w, h = size
    left, top, rw, rh = timeline.region(fit)
    x, y, out_w, out_h = round(left * w), round(top * h), max(2, round(rw * w)), max(2, round(rh * h))
    # Room for where the picture does not reach. An even number, or the colours would shift.
    before, above = (max(0, -v + 1) // 2 * 2 for v in (x, y))
    after, below = (max(0, v + 1) // 2 * 2 for v in (x + out_w - w, y + out_h - h))
    steps = [f"pad={w + before + after}:{h + above + below}:{before}:{above}:{background}"] if before or above or after or below else []
    return [*steps, f"crop={out_w}:{out_h}:{x + before}:{y + above}:exact=1"], (out_w, out_h)


def moving_filter(canvas: Canvas, p: Placed, info: ProbeInfo, target: tuple[int, int], fit: Fit | None = None) -> str:
    """The same as `clip_filter` for a clip whose frame moves."""
    background = hex_to_ffmpeg_color(canvas.bg_color)
    first, size = fit_filter(fit, (info.width, info.height), background)
    at = timeline.camera(p.clip, lambda frame: _still_rect(canvas, size, target, frame))
    rects = [at(p.clip.in_sec + float(n / p.fps)) for n in range(p.frames)]
    steps = moving_steps(size, rects, target, background)
    return ",".join([*(to_sdr() if info.hdr else []), *first, *steps, "setsar=1", "format=yuv420p"])


def clip_filter(canvas: Canvas, clip: Clip, info: ProbeInfo, target: tuple[int, int], fit: Fit | None = None) -> str:
    """Filters that bring the source picture of a clip into the output frame."""
    steps, (w, h) = fit_filter(fit, (info.width, info.height), hex_to_ffmpeg_color(canvas.bg_color))
    if clip.frame is None and canvas.mode == "custom":
        c = canvas.custom
        cw, ch = max(2, round(w * c.w_pct / 100)), max(2, round(h * c.h_pct / 100))
        steps.append(f"crop={cw}:{ch}:{round(w * c.x_pct / 100)}:{round(h * c.y_pct / 100)}:exact=1")
        rect, w, h = timeline.framed((cw, ch), target, "fit", 50, 50, 1), cw, ch
    else:
        rect = _still_rect(canvas, (w, h), target, clip.frame)
    fitted, (out_w, out_h) = fit_steps((w, h), rect, target)
    steps += fitted
    if (out_w, out_h) != target:
        steps.append(
            f"pad={target[0]}:{target[1]}:{(target[0] - out_w) // 2}:{(target[1] - out_h) // 2}"
            f":{hex_to_ffmpeg_color(canvas.bg_color)}"
        )
    return ",".join([*(to_sdr() if info.hdr else []), *steps, "setsar=1", "format=yuv420p"])


class PictureFeed:
    """Writes the frames of all clips into a pipe, from a thread."""

    def __init__(
        self, placed: list[Placed], media: dict[str, tuple[Path, ProbeInfo]], canvas: Canvas,
        target: tuple[int, int], job: ExportJob, on_frames: Callable[[int], None], layer: InsertLayer,
        fit_of: Callable[[Clip], Fit | None],
    ) -> None:
        self.fit_of = fit_of
        self.layer = layer
        self.placed, self.media, self.canvas, self.target = placed, media, canvas, target
        self.job, self.on_frames = job, on_frames
        self.error: Exception | None = None
        self.read_fd, self._write_fd = os.pipe()
        self._thread = threading.Thread(target=self._run, daemon=True, name="picture-feed")

    def start(self) -> None:
        self._thread.start()

    def finish(self) -> None:
        self._thread.join()
        if self.error is not None:
            raise self.error

    def _run(self) -> None:
        try:
            with os.fdopen(self._write_fd, "wb", buffering=0) as pipe:
                done = 0
                for p in self.placed:
                    self._clip(p, pipe)
                    done += p.frames
                    self.on_frames(done)
        except BrokenPipeError:
            pass  # the encoder stopped, and says why itself
        except Exception as exc:
            self.error = exc
        finally:
            self.layer.close()

    def _command(self, p: Placed) -> list[str]:
        path, info = self.media[p.clip.media_id]
        w, h = self.target
        cmd = ["ffmpeg", "-nostats", "-loglevel", "error", "-nostdin"]
        if info.is_audio_only:
            cmd += ["-f", "lavfi", "-i", f"color=c={hex_to_ffmpeg_color(self.canvas.bg_color)}:s={w}x{h}:r={p.fps}"]
            chain = "format=yuv420p"
        else:
            cmd += [*info.reader, *frames.seek(frames.on_screen(path, p.clip.in_sec)), "-i", str(path), "-map", "0:v:0"]
            fitted = (moving_filter(self.canvas, p, info, self.target, self.fit_of(p.clip)) if p.clip.moves
                      else clip_filter(self.canvas, p.clip, info, self.target, self.fit_of(p.clip)))
            chain = f"fps={p.fps}:start_time=0,{fitted}"
            if info.alpha:
                under = f"color=c={hex_to_ffmpeg_color(self.canvas.bg_color)}:s={info.width}x{info.height}:r={p.fps}"
                chain = f"fps={p.fps}:start_time=0,setpts=N[own];{under}[under];[under][own]overlay=shortest=1:format=gbrp,{fitted}"
        return [*cmd, "-vf", chain, "-frames:v", str(p.frames), "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]

    def _clip(self, p: Placed, pipe) -> None:
        self.job.raise_if_cancelled()
        size = self.target[0] * self.target[1] * 3 // 2
        with tempfile.TemporaryFile() as err:
            proc = subprocess.Popen(self._command(p), stdout=subprocess.PIPE, stderr=err)
            self.job.track(proc)
            assert proc.stdout is not None
            last, written = None, 0
            try:
                while written < p.frames:
                    frame = proc.stdout.read(size)
                    if len(frame) < size:
                        break
                    _write_all(pipe, self.layer.over(p.first_frame + written, frame))
                    last, written = frame, written + 1
            finally:
                proc.stdout.close()
                if written < p.frames and proc.poll() is None:
                    proc.wait() if last else proc.kill()
                proc.wait()
            self.job.raise_if_cancelled()
            if written == 0:
                err.seek(0)
                raise RuntimeError(f"no picture in clip {p.clip.id}: {err.read().decode('utf-8', 'replace')[-500:]}")
        # The source can end a frame or two before its stated length.
        for n in range(written, p.frames):
            _write_all(pipe, self.layer.over(p.first_frame + n, last))


def _write_all(pipe, data: bytes | np.ndarray) -> None:
    view = memoryview(data)
    while view:
        view = view[pipe.write(view):]


def _decode(path: Path, start: float, end: float, folder: Path, job: ExportJob) -> np.ndarray:
    """The sound of a file between two times: 48 kHz, two channels, 16 bit."""
    fd, name = tempfile.mkstemp(suffix=".raw", dir=folder)
    os.close(fd)
    raw = Path(name)
    proc = subprocess.Popen(
        ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin",
         "-ss", f"{start:.6f}", "-t", f"{end - start:.6f}", *sound_input(path),
         "-map", "0:a:0", "-af", "aresample=async=1:first_pts=0", "-ac", "2", "-ar", str(RATE), "-f", "s16le", str(raw)],
        stderr=subprocess.PIPE,
    )
    job.track(proc)
    _, err = proc.communicate()
    job.raise_if_cancelled()
    if proc.returncode != 0:
        raise RuntimeError(f"reading the sound of {path.name} failed: {err.decode('utf-8', 'replace')[-500:]}")
    if raw.stat().st_size < 4:
        return np.zeros((0, 2), dtype=np.int16)
    return np.memmap(raw, dtype=np.int16, mode="r").reshape(-1, 2)


def build_sound(
    placed: list[Placed], project: Project, output: Output,
    media: dict[str, tuple[Path, ProbeInfo]], folder: Path, job: ExportJob,
    shown: list[Shown] = [], effects: list[tuple[Effect, float]] = [], heard: list[Heard] = [],
) -> Path | None:
    """The sound of the clips with their linked tracks and of what is pinned to them, as one raw file.
    None when there is none."""
    over = [s for s in shown if s.insert.volume > 0 and media[s.insert.media_id][1].has_audio]
    span: dict[str, tuple[float, float]] = {}
    for p in placed:
        a, b = span.get(p.clip.media_id, (p.clip.in_sec, p.clip.out_sec))
        span[p.clip.media_id] = min(a, p.clip.in_sec), max(b, p.clip.out_sec)

    lanes: dict[str, list[tuple[np.ndarray, float, int]]] = {}
    for media_id, (start, end) in span.items():
        path, info = media[media_id]
        # A frame more than asked for: clip lengths are rounded to frames.
        end += 0.1
        lanes[media_id] = []
        source = project.source(media_id)
        own = output.source_volume * source.volume
        if info.has_audio and own > 0:
            lanes[media_id].append((_decode(path, start, end, folder, job), own, 0))
        for t in source.linked_tracks:
            a, b = max(0.0, start + t.offset), end + t.offset
            if b > a:
                # A track that starts later than the picture is silent until then.
                late = round((a - start - t.offset) * RATE)
                lanes[media_id].append((_decode(_track_file(t.id, t.name), a, b, folder, job), t.volume, late))
    if not any(lanes.values()) and not over and not effects and not heard:
        return None

    out = folder / "sound.f32"
    with out.open("wb") as f:
        for i, p in enumerate(placed):
            first, last = (round(Fraction(n) / p.fps * RATE) for n in (p.first_frame, p.first_frame + p.frames))
            mix = np.zeros((last - first, 2), dtype=np.float32)
            offset = round((p.clip.in_sec - span[p.clip.media_id][0]) * RATE)
            for samples, volume, late in lanes[p.clip.media_id]:
                quiet = min(max(0, late - offset), len(mix))
                part = samples[max(0, offset - late):max(0, offset - late) + len(mix) - quiet]
                mix[quiet:quiet + len(part)] += part.astype(np.float32) / 32768 * (volume * p.clip.volume)
            fade = min(FADE, len(mix) // 2)
            ramp = np.linspace(0, 1, fade, dtype=np.float32)[:, None]
            if fade and i > 0 and not timeline.continues(placed[i - 1].clip, p.clip):
                mix[:fade] *= ramp
            if fade and i + 1 < len(placed) and not timeline.continues(p.clip, placed[i + 1].clip):
                mix[-fade:] *= ramp[::-1]
            mix.tofile(f)
    if not over and not effects and not heard:
        return out

    whole = np.memmap(out, dtype=np.float32, mode="r+").reshape(-1, 2)

    def add(samples: np.ndarray, at: int, volume: float) -> None:
        samples = samples[max(0, -at):]
        at = max(0, at)
        part = whole[at:at + len(samples)]
        part += samples[:len(part)].astype(np.float32) / 32768 * volume

    for s in over:
        i, fps = s.insert, placed[0].fps
        samples = np.array(_decode(media[i.media_id][0], i.in_sec, i.in_sec + float(s.count / fps), folder, job))
        fade = min(FADE, len(samples) // 2)
        if fade:
            ramp = np.linspace(0, 1, fade)[:, None]
            samples[:fade] = samples[:fade] * ramp
            samples[-fade:] = samples[-fade:] * ramp[::-1]
        add(samples, round(Fraction(s.begin) / fps * RATE), i.volume)
    decoded: dict[str, np.ndarray] = {}
    for e, start in effects:
        if e.track_id not in decoded:
            path = _track_file(e.track_id, e.name)
            decoded[e.track_id] = _decode(path, 0, min(probe(path).duration + 0.1, len(whole) / RATE + e.lead), folder, job)
        add(decoded[e.track_id], round(start * RATE), e.volume)
    if any(h.track.duck for h in heard):
        def spoken(file: str) -> list[tuple[float, float]]:
            path, info = media.get(file) or (_track_file(file, None), None)
            return sound.about(path)["voice"] if info is None or info.has_audio else []
        voice = timeline.voices(placed, heard, project, output, spoken)
    for h in heard:
        job.raise_if_cancelled()
        _lay_under(whole, h, sound.ducking(voice, h.track.duck) if h.track.duck else [], folder, job)
    whole.flush()
    return out


def _lay_under(whole: np.ndarray, h: Heard, corners: list[tuple[float, float]], folder: Path, job: ExportJob) -> None:
    """Add a sound that has a beginning, an end, fades and a voice to step back under."""
    t = h.track
    first, last = round(h.start * RATE), min(len(whole), round(h.end * RATE))
    path = _track_file(t.id, t.name)
    long = (last - first) / RATE
    file = _decode(path, 0 if t.loop else t.in_sec, probe(path).duration + 0.1 if t.loop else t.in_sec + long, folder, job)
    if t.loop and t.duration:
        # Where the editor starts it again.
        file = file[:round(t.duration * RATE)]
    if not len(file):
        return
    fade_in, fade_out = sound.faded(long, t.fade_in, t.fade_out)
    block = 10 * RATE
    for at in range(0, last - first, block):
        n = min(block, last - first - at)
        if t.loop:
            part = file[(np.arange(at, at + n) + round(t.in_sec * RATE)) % len(file)]
        else:
            part = file[at:at + n]
        if not len(part):
            break
        k = np.arange(at, at + len(part), dtype=np.float32)[:, None] / RATE
        gain = np.full_like(k, t.volume / 32768)
        if fade_in:
            gain *= np.clip(k / fade_in, 0, 1)
        if fade_out:
            gain *= np.clip((long - k) / fade_out, 0, 1)
        ducked = sound.curve(corners, first + at, len(part))
        whole[first + at:first + at + len(part)] += part * (gain if ducked is None else gain * ducked)


def _track_file(track_id: str, name: str | None) -> Path:
    path = find_extra_audio(track_id)
    if path is None:
        raise MissingMedia(f"The sound {name or track_id} is no longer on the server. Add it again.")
    return path


def open_media(output: Output) -> dict[str, tuple[Path, ProbeInfo]]:
    media: dict[str, tuple[Path, ProbeInfo]] = {}
    for used in [*output.clips, *output.inserts]:
        if used.media_id in media:
            continue
        path = find_export_file(used.media_id)
        if path is None:
            raise MissingMedia("A video or a picture used here is no longer on the server. Add it again.")
        media[used.media_id] = path, probe(path)
    return media


def render(
    project: Project,
    output: Output,
    transcript: Callable[[str], list[Segment]],
    out: Path,
    render_url: str,
    on_progress: Callable[[int], None],
    job: ExportJob,
    watermark: bool,
) -> None:
    """Render an output of any number of clips into an mp4. Blocking."""
    media = open_media(output)
    clips = timeline.merged(output.clips)
    fps = output_fps([media[c.media_id][1] for c in clips])
    placed = timeline.place(clips, fps)
    pins = timeline.Pins(output.clips, placed)
    shown, effects = pins.inserts(output.inserts), pins.effects(output.effects)
    first = media[clips[0].media_id][1]
    canvas = output.canvas
    if first.is_audio_only and canvas.preset == "source":
        canvas = canvas.model_copy(update={"preset": "9:16"})
    target = target_size(canvas, first)
    count = sum(p.frames for p in placed)

    segments: list[Segment] = []
    if output.captions.enabled:
        if output.captions.track == "clips":
            segments = timeline.captions(placed, transcript)
        else:
            segments = project.track_segments.get(output.captions.track, [])
            if any(t.id == output.captions.track for t in output.tracks):
                segments = timeline.track_captions(pins.tracks(output.tracks), output.captions.track, segments)
    overlay = watermark or any(s.text.strip() for s in segments)

    with tempfile.TemporaryDirectory(prefix="cutstorm-export-") as tmp:
        # Sound that only plays from beginning to end is mixed in by ffmpeg, as ever.
        plain = output.plain_sound
        heard = [] if plain else pins.tracks(output.tracks)
        mixed = build_sound(placed, project, output, media, Path(tmp), job, shown, effects, heard)
        if mixed is not None and output.loudness is not None:
            job.raise_if_cancelled()
            sound.master(mixed, output.loudness)
        report = (lambda n: None) if overlay else (lambda n: on_progress(min(99, n * 100 // count)))
        layer = InsertLayer(shown, media, canvas.bg_color, target, fps, job)
        feed = PictureFeed(placed, media, canvas, target, job, report, layer, project.fit_of)
        cmd = ["ffmpeg", "-y", "-nostats", "-loglevel", "error",
               "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{target[0]}x{target[1]}",
               "-framerate", str(fps), "-i", f"pipe:{feed.read_fd}"]
        inputs = 1
        if overlay:
            cmd += ["-f", "image2pipe", "-framerate", str(fps), "-i", "pipe:0"]
            inputs += 1
        if mixed is not None:
            cmd += ["-f", "f32le", "-ar", str(RATE), "-ac", "2", "-i", str(mixed)]
            inputs += 1
        extras = [(_track_file(t.id, t.name), t.volume) for t in output.tracks if plain]
        for path, _volume in extras:
            cmd += sound_input(path)
        audio_chain, audio_args = audio_mix(
            source=inputs - 1 if mixed is not None else None, source_volume=1.0,
            extras=extras, first_extra=inputs,
        )
        # Raw frames carry no colour matrix. Untold, ffmpeg takes them for BT.601 and converts them.
        picture = "[0:v]setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709"
        picture += "[p];[p][1:v]overlay=format=auto[v]" if overlay else "[v]"
        cmd += ["-filter_complex", ";".join(filter(None, [picture, audio_chain])), "-map", "[v]", *audio_args,
                *h264_args(*target, fps), "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                # Counted, not "-shortest", which can drop the last frames.
                "-frames:v", str(count), *frames.lasting(float(count / fps)), str(out)]
        log.info("clips_export clips=%d frames=%d fps=%s target=%dx%d overlay=%s", len(clips), count, fps, *target, overlay)
        feed.start()
        try:
            if overlay:
                captions = output.captions
                state = renderer.build_render_state(
                    segments, captions.style, captions.position, captions.size, canvas,
                    *target, float(count / fps), False, watermark=watermark,
                )
                renderer.run_with_overlay(
                    cmd, state, fps=fps, segments=segments, style=captions.style,
                    on_progress=on_progress, render_url=render_url, job=job, pass_fds=(feed.read_fd,),
                )
            else:
                _run(cmd, feed.read_fd, job)
        except Exception:
            job.raise_if_cancelled()
            if feed.error is not None:
                raise feed.error
            raise
        feed.finish()
    on_progress(100)


def _run(cmd: list[str], read_fd: int, job: ExportJob) -> None:
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=err, pass_fds=(read_fd,))
        os.close(read_fd)
        job.track(proc)
        code = proc.wait()
        job.raise_if_cancelled()
        if code != 0:
            err.seek(0)
            raise RuntimeError(f"ffmpeg failed (code {code}):\n{err.read().decode('utf-8', 'replace')[-3000:]}")
