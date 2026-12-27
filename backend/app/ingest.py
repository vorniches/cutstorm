"""Taking media in: a new file becomes a project, and whisper runs over it in the background."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path

from fastapi import HTTPException, UploadFile

from . import light, storage, ws
from .models import ExtraAudioResponse, Segment, TranscribeResponse, Word
from .storage import (
    AUDIO_EXTS,
    MAX_UPLOAD_BYTES,
    atomic_write_text,
    edit_meta,
    find_media_file,
    hash_file,
    meta_lock,
    meta_path,
    find_preview,
    preview_path,
    update_meta,
    video_path,
)
from .video_codec import clear_args
from .transcribe import ProbeInfo, align_known_text, probe, probe_pixels, sound_input, transcribe_stream

log = logging.getLogger("cutstorm")


_preview_building: set[str] = set()


def _video_codec(path: Path) -> str | None:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=codec_name", "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=30,
        ).stdout.strip()
        return out or None
    except Exception:
        return None


def _ensure_preview(video_id: str, src: Path) -> None:
    """Build a preview in the background for browser-hostile codecs
    (e.g. iPhone HEVC screen recordings, GIFs, ProRes): browsers either can't decode them
    or stall for seconds per seek. Playback serves the preview; export,
    peaks, thumbnails and whisper keep reading the original."""
    if find_preview(video_id) is not None or video_id in _preview_building:
        return
    if _video_codec(src) not in ("hevc", "gif", "prores", "qtrle", "png"):
        return
    clear = probe(src).alpha
    _preview_building.add(video_id)

    def worker() -> None:
        dst = preview_path(video_id, "webm" if clear else "mp4")
        tmp = dst.with_name(dst.name + ".part")
        size = r"scale=-2:trunc(min(1280\,ih)/2)*2"
        cmd = [
            "ffmpeg", "-y", "-nostats", "-loglevel", "error", *sound_input(src),
            "-vf", f"{size}:out_color_matrix=bt709:out_range=tv,format=yuva420p", *clear_args(), "-g", "30",
            "-c:a", "libopus", "-b:a", "128k", "-f", "webm", str(tmp),
        ] if clear else [
            "ffmpeg", "-y", "-nostats", "-loglevel", "error", *sound_input(src),
            "-vf", size,
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "30",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k",
            "-movflags", "+faststart", "-f", "mp4", str(tmp),
        ]
        try:
            subprocess.run(cmd, check=True, capture_output=True)
            tmp.rename(dst)
            log.info("preview.ready video_id=%s bytes=%d", video_id, dst.stat().st_size)
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            log.warning("preview.failed video_id=%s: %s", video_id, exc)
        finally:
            _preview_building.discard(video_id)

    threading.Thread(target=worker, daemon=True, name=f"preview-{video_id}").start()


_preview_asked: set[str] = set()


def preview_missing(video_id: str, src: Path) -> None:
    """The server may have been stopped while it made one. Looked into once, a browser asks for a file in many parts."""
    if video_id not in _preview_asked:
        _preview_asked.add(video_id)
        _ensure_preview(video_id, src)


# Background transcription tasks keyed by video_id. Each entry is
# (task, cancel_flag). The flag lets callers interrupt a running whisper
# without waiting for asyncio.CancelledError to propagate through the thread
# pool — transcribe_stream polls the flag between segments.
transcribe_tasks: dict[str, tuple[asyncio.Task, dict]] = {}

# Transcriptions wait for each other: one already uses the whole machine.
_whisper_queue = ThreadPoolExecutor(max_workers=1, thread_name_prefix="whisper")


def _cancel_transcribes(except_video_id: str | None = None) -> None:
    """Flip the cancel flag + task.cancel() for every in-flight transcribe
    except optionally the one for `except_video_id`. Called on new upload so
    switching videos doesn't leave stale whisper runs eating CPU."""
    for vid, (task, flag) in list(transcribe_tasks.items()):
        if vid == except_video_id:
            continue
        flag["v"] = True
        if not task.done():
            log.info("bg.transcribe cancelling stale task video_id=%s", vid)
            task.cancel()


async def _run_transcribe_stream(
    video_id: str,
    media: Path,
    language: str | None,
    model: str | None,
    jid: str | None,
    cache_key: str,
    cancelled: dict,
    text: str | None = None,
    part: tuple[float, float] | None = None,
    filter_silence: bool = True,
) -> None:
    """Drive transcribe_stream in a worker thread, push each segment via WS.
    Also writes each segment to meta.json incrementally so a page reload can
    recover the in-progress transcription state. Of a `part`, the words are put
    among the others once all of them are there."""
    log.info("bg.transcribe start video_id=%s", video_id)
    t0 = time.perf_counter()

    def cancel_check() -> bool:
        return cancelled["v"]

    def stopped(status: str, **more) -> None:
        """Record why this run ended, unless the project has moved on: another
        run has started, or the state was settled without this one."""
        entry = transcribe_tasks.get(video_id)
        if entry is not None and entry[1] is not cancelled:
            return
        edit_meta(video_id, lambda d: d.update(status=status, **more) if d.get("status") == "pending" else None)

    def on_segment(seg: Segment, idx: int, pct: int) -> None:
        if cancelled["v"] or part is not None:
            return  # a new run may be filling the same list already
        ws.push(jid, {
            "phase": "segment",
            "video_id": video_id,
            "index": idx,
            "segment": seg.model_dump(),
            "percent": pct,
        })
        # Incrementally persist so reload can show partial progress. Only the new
        # segment is written: the ones before it may have been edited already.
        def add(data: dict) -> None:
            segments = data.get("segments") or []
            if not segments or segments[-1]["start"] != seg.start:
                segments.append(seg.model_dump())
            data["segments"] = segments
            data["percent"] = pct
        edit_meta(video_id, add)

    def on_progress(phase: str, percent: int) -> None:
        ws.push(jid, {"phase": phase, "percent": percent, "video_id": video_id})

    def worker() -> tuple[list[Segment], str | None]:
        if cancelled["v"]:
            return [], None
        if part is not None:
            return _transcribe_part(media, part, language, model, text, filter_silence, on_progress, cancel_check)
        known = align_known_text(media, text, language) if text else None
        if known is not None:
            on_segment(known, 0, 100)
            return [known], language
        return transcribe_stream(
            media,
            language=language,
            model_name=model,
            on_segment=on_segment,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )

    try:
        segments, detected = await asyncio.get_running_loop().run_in_executor(_whisper_queue, worker)
    except asyncio.CancelledError:
        cancelled["v"] = True
        log.info("bg.transcribe cancelled video_id=%s", video_id)
        stopped("cancelled")
        ws.push(jid, {"phase": "transcribe_cancelled", "video_id": video_id})
        return
    except Exception as exc:
        log.exception("bg.transcribe failed video_id=%s err=%s", video_id, exc)
        stopped("error", error=str(exc))
        ws.push(jid, {"phase": "transcribe_error", "video_id": video_id, "error": str(exc)})
        return
    finally:
        # A restarted transcription of the same video has its own entry by now.
        entry = transcribe_tasks.get(video_id)
        if entry is not None and entry[1] is cancelled:
            del transcribe_tasks[video_id]

    if cancelled["v"]:
        # cancel_check bailed cleanly out of transcribe_stream — user already
        # moved on to another video, leave the partial snapshot as "cancelled".
        log.info("bg.transcribe interrupted mid-stream video_id=%s", video_id)
        stopped("cancelled")
        ws.push(jid, {"phase": "transcribe_cancelled", "video_id": video_id})
        return

    if part is not None:
        def put(data: dict) -> None:
            kept = _outside([Segment.model_validate(s) for s in data.get("segments") or []], part)
            data["segments"] = [s.model_dump() for s in sorted([*kept, *segments], key=lambda s: s.start)]
            data.update(status="done", percent=100, speech="found" if data["segments"] else "none_found")
            data["language"] = data.get("language") or detected
        edit_meta(video_id, put)
        ws.push(jid, {"phase": "transcribe_done", "video_id": video_id, "percent": 100, "language": detected, "total_segments": len(segments)})
        log.info("bg.transcribe part done video_id=%s from=%.2f to=%.2f segments=%d", video_id, *part, len(segments))
        return

    # The segments are on disk already, with whatever the user edited meanwhile.
    update_meta(video_id, {
        "language": detected,
        "speech": "found" if segments else "none_found",
        "_cache_key": cache_key,
        "status": "done",
        "percent": 100,
        "job_id": jid,
    })

    ws.push(jid, {
        "phase": "transcribe_done",
        "video_id": video_id,
        "percent": 100,
        "language": detected,
        "total_segments": len(segments),
    })
    log.info(
        "bg.transcribe done video_id=%s segments=%d elapsed=%.1fs",
        video_id, len(segments), time.perf_counter() - t0,
    )


def _transcribe_part(
    media: Path, part: tuple[float, float], language: str | None, model: str | None, text: str | None, filter_silence: bool,
    on_progress, cancel_check,
) -> tuple[list[Segment], str | None]:
    """What is said between two times of a file, in the time of the file. Blocking."""
    first, last = part
    with tempfile.TemporaryDirectory(prefix="cutstorm-part-") as folder:
        piece = Path(folder) / "part.wav"
        subprocess.run(["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", "-ss", f"{first:.6f}", "-t", f"{last - first:.6f}",
                        *sound_input(media), "-map", "0:a:0", "-ac", "1", "-ar", "16000", str(piece)], check=True, capture_output=True)
        known = align_known_text(piece, text, language) if text else None
        if known is not None:
            found, detected = [known], language
        else:
            found, detected = transcribe_stream(piece, language=language, model_name=model, on_progress=on_progress,
                                                cancel_check=cancel_check, filter_silence=filter_silence)
    out = []
    for s in found:
        # Of silence, the model tells times that lie past the end.
        words = [Word(start=first + w.start, end=min(first + w.end, last), text=w.text) for w in s.words if first + w.start < last]
        if first + s.start < last and (words or not s.words):
            said = " ".join(w.text for w in words) if len(words) < len(s.words) else s.text
            out.append(Segment(start=first + s.start, end=min(first + s.end, last), text=said, words=words))
    return out, detected


def _outside(segments: list[Segment], part: tuple[float, float]) -> list[Segment]:
    """The segments without what is said in a part. One that reaches over an edge of it keeps its other words."""
    first, last = part
    out = []
    for s in segments:
        if s.end <= first or s.start >= last:
            out.append(s)
            continue
        for side in ([w for w in s.words if (w.start + w.end) / 2 < first], [w for w in s.words if (w.start + w.end) / 2 >= last]):
            if side:
                out.append(Segment(start=side[0].start, end=side[-1].end, text=" ".join(w.text for w in side), words=side))
    return out


def receive_upload(file: UploadFile, prefix: str) -> Path:
    """Copy an upload into a temporary file in the uploads folder. Blocking."""
    storage.UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = storage.UPLOADS_DIR / f".incoming-{prefix}-{os.getpid()}-{id(file)}"
    max_bytes = int(os.environ.get("MAX_UPLOAD_BYTES", str(MAX_UPLOAD_BYTES)))
    written = 0
    try:
        with tmp.open("wb") as out:
            while chunk := file.file.read(1 << 20):
                written += len(chunk)
                if written > max_bytes:
                    raise HTTPException(status_code=413, detail=f"file exceeds {max_bytes} bytes")
                out.write(chunk)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    return tmp


def _probe_new(path: Path) -> ProbeInfo:
    """Recordings made in a browser do not say how long they are, and cannot be
    searched. Written anew, without encoding, they can."""
    info = probe(path)
    if info.duration > 0:
        return info
    whole = path.with_name(f".{path.stem}.whole{path.suffix}")
    try:
        subprocess.run(["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", "-i", str(path), "-map", "0", "-c", "copy", str(whole)],
                       check=True, capture_output=True)
        info = probe(whole)
        whole.replace(path)
    finally:
        whole.unlink(missing_ok=True)
    return info


def _store_media(tmp_path: Path, ext: str, filename: str | None) -> tuple[str, Path, ProbeInfo]:
    """Name the file after its content, unless it is here already, and probe it. Blocking."""
    video_id = hash_file(tmp_path)
    existing = find_media_file(video_id)
    if existing is not None:
        tmp_path.unlink(missing_ok=True)
        final = existing
    else:
        final = video_path(video_id, ext)
        tmp_path.rename(final)

    try:
        info = _probe_new(final)
    except Exception as exc:
        log.warning("finalize.unreadable filename=%r err=%s", filename, exc)
        if existing is None:
            final.unlink(missing_ok=True)
        raise HTTPException(status_code=422, detail="This file is damaged or is not a video or audio file.")

    _ensure_preview(video_id, final)
    return video_id, final, info


async def finalize_uploaded_media(
    tmp_path: Path,
    ext: str,
    filename: str | None,
    language: str | None,
    model: str | None,
    generate_subs: bool,
    jid: str | None,
    from_editor: bool = True,
) -> TranscribeResponse:
    """Shared post-ingest flow for both file-upload and URL-import paths.

    Takes a downloaded/uploaded temp file, hashes it into a video_id, dedups
    against existing media, returns cached TranscribeResponse on hit, else
    writes initial meta and kicks off the background whisper task when
    requested. A video that already has a project keeps it: only a new
    transcription replaces the segments, and nothing touches the rest.

    `from_editor=False` is for projects created through the API: those start
    clean, and leave the transcriptions running in the editor alone.
    """
    # Hashing gigabytes takes a while: the server keeps answering meanwhile.
    # There is no other await below, so the project changes in one go.
    video_id, final, info = await asyncio.to_thread(_store_media, tmp_path, ext, filename)

    cache_key = json.dumps({"model": model, "language": language}, sort_keys=True)
    meta_file = meta_path(video_id)

    previous: dict = {}
    if meta_file.exists():
        cached = json.loads(meta_file.read_text())
        if from_editor:
            previous = cached
        if cached.get("_cache_key") == cache_key:
            log.info("finalize.cache_hit video_id=%s", video_id)
            cached.pop("_cache_key", None)
            return TranscribeResponse(**cached)

    # Kill every in-flight whisper for OTHER videos — user is switching focus,
    # the stale runs would only burn CPU and slow the new one down.
    if from_editor:
        _cancel_transcribes(except_video_id=video_id)

    old = transcribe_tasks.get(video_id)
    if old is not None:
        old_task, old_flag = old
        if not old_task.done():
            log.info("finalize.cancelling previous task video_id=%s", video_id)
            old_flag["v"] = True
            old_task.cancel()

    # Silent inputs (gifs, screen recordings without a mic) have nothing for
    # whisper to chew on — force-skip transcription so we don't spawn a task
    # that would just spin and emit zero segments.
    if not info.has_audio:
        if generate_subs:
            log.info("finalize.no_audio_skip_whisper video_id=%s", video_id)
        generate_subs = False

    if previous and not generate_subs:
        # Nothing to transcribe: go on with the project as it is.
        update_meta(video_id, {"status": "done", "percent": 100, "job_id": jid})
        log.info("finalize.kept video_id=%s", video_id)
        return TranscribeResponse(**{**previous, "status": "done", "percent": 100, "job_id": jid})

    immediate = TranscribeResponse(
        video_id=video_id,
        duration=info.duration,
        width=info.width,
        height=info.height,
        language=None,
        segments=[],
        original_filename=filename,
        model=model,
        is_audio_only=info.is_audio_only,
        status="pending" if generate_subs else "done",
        percent=0 if generate_subs else 100,
        job_id=jid,
        project=previous.get("project"),
    )

    initial_meta = json.loads(immediate.model_dump_json())
    initial_meta["_cache_key"] = "__no_subs__" if not generate_subs else "__pending__"
    initial_meta["status"] = "done" if not generate_subs else "pending"
    initial_meta["percent"] = 100 if not generate_subs else 0
    initial_meta["job_id"] = jid
    with meta_lock:
        atomic_write_text(meta_file, json.dumps(initial_meta))

    if generate_subs:
        _start_transcription(video_id, final, language, model, jid, cache_key)
        log.info("finalize.bg_started video_id=%s", video_id)
    else:
        log.info("finalize.subs_disabled video_id=%s", video_id)

    return immediate


def _start_transcription(
    video_id: str, media: Path, language: str | None, model: str | None, jid: str | None, cache_key: str,
    text: str | None = None, part: tuple[float, float] | None = None, filter_silence: bool = True,
) -> None:
    cancel_flag: dict = {"v": False}
    task = asyncio.get_running_loop().create_task(_run_transcribe_stream(
        video_id=video_id, media=media, language=language, model=model,
        jid=jid, cache_key=cache_key, cancelled=cancel_flag, text=text, part=part, filter_silence=filter_silence,
    ))
    transcribe_tasks[video_id] = (task, cancel_flag)


def write_media_meta(media_id: str, info: ProbeInfo, name: str | None, segments: list[Segment], **more) -> None:
    """Describe a file that belongs to projects of clips and is no project itself."""
    meta = TranscribeResponse(
        video_id=media_id, duration=info.duration, width=info.width, height=info.height,
        segments=segments, original_filename=name, is_audio_only=info.is_audio_only,
        status="done", percent=100,
    ).model_dump(mode="json")
    meta |= {"media_only": True, "_cache_key": "__no_subs__", **more}
    atomic_write_text(meta_path(media_id), json.dumps(meta))


async def add_media(tmp_path: Path, ext: str, filename: str | None) -> str:
    """Take in a file for a project made of clips. Returns its media id.

    A file that is here already keeps its transcript, and stays a project of its
    own if it was one."""
    media_id, _final, info = await asyncio.to_thread(_store_media, tmp_path, ext, filename)
    with meta_lock:
        if not meta_path(media_id).exists():
            write_media_meta(media_id, info, filename, [])
    light.ensure(media_id)
    return media_id


# Larger pictures are of no use in a frame, and slow to show.
MAX_PICTURE = 4096


def add_picture(file: UploadFile) -> str:
    """Take in a picture to be shown over clips. Returns its media id. Blocking.

    It is written anew: upright, in a size and a format that browsers and ffmpeg read alike."""
    tmp = receive_upload(file, "picture")
    made = None
    try:
        try:
            clear = "a" in (probe_pixels(tmp) or "").replace("gray", "")
            made = tmp.with_name(f"{tmp.name}.{'png' if clear else 'jpg'}")
            size = f"scale='min(iw,{MAX_PICTURE})':'min(ih,{MAX_PICTURE})':force_original_aspect_ratio=decrease"
            subprocess.run(["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", "-i", str(tmp), "-map", "0:v:0", "-vf", size,
                            "-frames:v", "1", "-update", "1", "-q:v", "2", "-map_metadata", "-1", str(made)], check=True, capture_output=True)
            info = probe(made)
        except Exception as exc:
            log.warning("picture.unreadable name=%r err=%s", file.filename, getattr(exc, "stderr", None) or exc)
            raise HTTPException(status_code=422, detail="This file is damaged or is not a picture.")
        media_id = hash_file(made)
        if find_media_file(media_id) is None:
            made.replace(video_path(media_id, made.suffix[1:]))
        info = replace(info, duration=0.0, fps=None, has_audio=False)
        with meta_lock:
            if not meta_path(media_id).exists():
                write_media_meta(media_id, info, file.filename, [], picture=True, probe={"fps": None, "has_audio": False})
        return media_id
    finally:
        tmp.unlink(missing_ok=True)
        if made is not None:
            made.unlink(missing_ok=True)


def transcribe_media(
    media_id: str, language: str | None, model: str | None, text: str | None = None,
    part: tuple[float, float] | None = None, filter_silence: bool = True,
) -> bool:
    """Queue a new transcription of a media file, or of a part of it. False when it has no sound."""
    media = find_media_file(media_id)
    if media is None:
        raise HTTPException(status_code=404, detail="video not found")
    info = probe(media)
    if not info.has_audio:
        return False
    if part is not None and part[0] >= info.duration:
        raise HTTPException(status_code=422, detail=f"from_sec is past the end of the file, which is {info.duration:.2f} s long")
    running = transcribe_tasks.get(media_id)
    if running is not None and not running[0].done():
        if part is not None:
            raise HTTPException(status_code=409, detail="this file is being listened to now: wait until its status is no longer pending")
        running[1]["v"] = True
        running[0].cancel()
    cache_key = json.dumps({"model": model, "language": language}, sort_keys=True)
    update_meta(media_id, {
        "status": "pending", "percent": 0, "error": None, "job_id": media_id, "speech": None,
        # The rest of the words stay when only a part is listened to again.
        **({"segments": [], "model": model, "_cache_key": "__pending__"} if part is None else {}),
    })
    _start_transcription(media_id, media, language, model, media_id, cache_key, text, part, filter_silence)
    return True


def store_extra_audio(file: UploadFile) -> ExtraAudioResponse:
    """Write an uploaded audio file to uploads/extra_<hash>.<ext> (dedup by
    content hash) and probe it. Blocking."""
    if not file.filename:
        raise HTTPException(status_code=400, detail="missing filename")
    ext = file.filename.rsplit(".", 1)[-1].lower() if "." in file.filename else ""
    if ext not in AUDIO_EXTS:
        raise HTTPException(
            status_code=415,
            detail=f"unsupported audio type: .{ext} (allowed: {AUDIO_EXTS})",
        )
    tmp = receive_upload(file, "extra")
    extra_id = hash_file(tmp)
    final = storage.UPLOADS_DIR / f"extra_{extra_id}.{ext}"
    known = final.exists()
    if known:
        tmp.unlink(missing_ok=True)
    else:
        tmp.rename(final)
    try:
        info = _probe_new(final)
    except Exception as exc:
        log.warning("extra_audio.unreadable name=%r err=%s", file.filename, exc)
        if not known:
            final.unlink(missing_ok=True)
        raise HTTPException(status_code=422, detail="This file is damaged or is not an audio file.")
    log.info("extra_audio.uploaded id=%s name=%r duration=%.2fs", extra_id, file.filename, info.duration)
    return ExtraAudioResponse(
        extra_audio_id=extra_id,
        duration=info.duration,
        name=file.filename,
    )
