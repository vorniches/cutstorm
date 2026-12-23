"""API: upload and transcription, for the video itself and for extra audio tracks."""
from __future__ import annotations

import asyncio
import logging
import os

from fastapi import APIRouter, File, Form, Header, HTTPException, Query, UploadFile

from . import storage, ws
from .ingest import finalize_uploaded_media, transcribe_tasks
from .models import Segment, TranscribeResponse
from .storage import (
    EXTRA_ID_RE,
    MAX_UPLOAD_BYTES,
    ext_from_filename,
    find_extra_audio,
    update_meta,
    validate_video_id,
)
from .transcribe import align_known_text, probe, transcribe_stream

log = logging.getLogger("cutstorm")
router = APIRouter()


@router.post("/api/transcribe", response_model=TranscribeResponse)
async def api_transcribe(
    file: UploadFile = File(...),
    language: str | None = Form(default="ru"),
    model: str | None = Form(default=None),
    generate_subs: bool = Form(default=True),
    job_id: str | None = Query(default=None),
    x_job_id: str | None = Header(default=None),
) -> TranscribeResponse:
    """Upload + probe + return video_id immediately. Whisper (when requested)
    runs as a background task and streams segments via WS phase='segment'."""
    jid = job_id or x_job_id
    log.info(
        "transcribe.request filename=%r language=%s model=%s generate_subs=%s job_id=%s",
        file.filename, language, model, generate_subs, jid,
    )

    ext = ext_from_filename(file.filename)
    storage.UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = storage.UPLOADS_DIR / f".incoming-{os.getpid()}-{id(file)}"
    max_bytes = int(os.environ.get("MAX_UPLOAD_BYTES", str(MAX_UPLOAD_BYTES)))
    written = 0
    try:
        with tmp.open("wb") as out:
            while chunk := file.file.read(1 << 20):
                written += len(chunk)
                if written > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"file exceeds {max_bytes} bytes",
                    )
                out.write(chunk)
    except HTTPException:
        tmp.unlink(missing_ok=True)
        raise
    upload_bytes = tmp.stat().st_size
    log.info("transcribe.upload bytes=%d (%.1f MB)", upload_bytes, upload_bytes / 1024 / 1024)

    return finalize_uploaded_media(
        tmp_path=tmp,
        ext=ext,
        filename=file.filename,
        language=language,
        model=model,
        generate_subs=generate_subs,
        jid=jid,
    )


@router.post("/api/transcribe/{video_id}/cancel")
def cancel_transcribe(video_id: str) -> dict:
    """Interrupt the background whisper task for this video. The partial meta
    is left behind with status='cancelled' so a page reload shows the correct
    state. Disk artifacts (video, meta, output) are not removed — use
    DELETE /api/transcripts/{id} for that."""
    validate_video_id(video_id)
    entry = transcribe_tasks.get(video_id)
    if entry is None:
        return {"ok": True, "cancelled": False}
    task, flag = entry
    flag["v"] = True
    if not task.done():
        task.cancel()
        log.info("transcribe.cancel video_id=%s", video_id)
        update_meta(video_id, {"status": "cancelled"})
        return {"ok": True, "cancelled": True}
    return {"ok": True, "cancelled": False}


# In-flight extra-audio transcribe runs keyed by extra_audio_id. Each entry
# is a cancel flag dict — the worker thread polls flag["v"] between segments
# and bails when set. Mirrors `transcribe_tasks` semantics for source video.
_extra_transcribe_cancels: dict[str, dict] = {}


@router.post("/api/transcribe-extra")
async def api_transcribe_extra(
    extra_audio_id: str = Form(...),
    language: str | None = Form(default="ru"),
    model: str | None = Form(default=None),
    text: str | None = Form(default=None),
    job_id: str | None = Query(default=None),
    x_job_id: str | None = Header(default=None),
) -> dict:
    """Run whisper on a previously uploaded extra audio track. When `text` says
    what the track should contain, that text is timed directly and whisper only
    runs if the recording does not follow it. Streams progress
    via the same WS channel as /api/transcribe (phases prefixed with
    `extra_*`), then returns the final segments. The result is NOT cached on
    disk — extra-audio transcripts are stored client-side in the project
    state (`extra_segments` field) so they survive reload alongside the
    source transcript."""
    jid = job_id or x_job_id
    if not EXTRA_ID_RE.match(extra_audio_id):
        raise HTTPException(status_code=400, detail="invalid extra_audio_id")
    extra_path = find_extra_audio(extra_audio_id)
    if extra_path is None:
        raise HTTPException(status_code=404, detail="extra audio not found")

    log.info("transcribe_extra.start id=%s job_id=%s", extra_audio_id, jid)

    info = probe(extra_path)

    # Replace any in-flight run for the SAME extra audio (user clicked
    # "Generate" again before the first one finished). Different extra IDs
    # run in parallel — same as how /api/transcribe per-video tasks work.
    prev = _extra_transcribe_cancels.pop(extra_audio_id, None)
    if prev is not None:
        prev["v"] = True
        log.info("transcribe_extra.preempt previous run id=%s", extra_audio_id)

    cancel_flag: dict = {"v": False}
    _extra_transcribe_cancels[extra_audio_id] = cancel_flag

    def on_segment(seg: Segment, idx: int, pct: int) -> None:
        ws.push(jid, {
            "phase": "extra_segment",
            "extra_audio_id": extra_audio_id,
            "index": idx,
            "segment": seg.model_dump(),
            "percent": pct,
        })

    def on_progress(phase: str, percent: int) -> None:
        # Re-tag phase so the frontend can route extra-track progress without
        # being confused with source-video progress.
        ws.push(jid, {
            "phase": f"extra_{phase}",
            "percent": percent,
            "extra_audio_id": extra_audio_id,
        })

    def cancel_check() -> bool:
        return cancel_flag["v"]

    def worker() -> tuple[list[Segment], str | None]:
        if text:
            known = align_known_text(extra_path, text, language)
            if known is not None:
                on_segment(known, 0, 100)
                return [known], language
        return transcribe_stream(
            extra_path,
            language=language,
            model_name=model,
            on_segment=on_segment,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )

    try:
        segments, detected = await asyncio.to_thread(worker)
    except Exception as exc:
        _extra_transcribe_cancels.pop(extra_audio_id, None)
        log.exception("transcribe_extra.failed id=%s err=%s", extra_audio_id, exc)
        ws.push(jid, {"phase": "extra_transcribe_error", "extra_audio_id": extra_audio_id, "error": str(exc)})
        raise HTTPException(status_code=500, detail=f"extra transcribe failed: {exc}")

    # Drop our slot before notifying — by the time the client reads the
    # response, the cancel flag is no longer relevant.
    if _extra_transcribe_cancels.get(extra_audio_id) is cancel_flag:
        _extra_transcribe_cancels.pop(extra_audio_id, None)

    if cancel_flag["v"]:
        log.info(
            "transcribe_extra.cancelled id=%s segments_so_far=%d",
            extra_audio_id, len(segments),
        )
        ws.push(jid, {
            "phase": "extra_transcribe_cancelled",
            "extra_audio_id": extra_audio_id,
            "total_segments": len(segments),
        })
        # Still return what we have so the client can keep partial captions
        # if it wants — symmetric with the source-track behaviour.
        return {
            "extra_audio_id": extra_audio_id,
            "duration": info.duration,
            "language": detected,
            "segments": [s.model_dump() for s in segments],
            "cancelled": True,
        }

    ws.push(jid, {
        "phase": "extra_transcribe_done",
        "extra_audio_id": extra_audio_id,
        "percent": 100,
        "language": detected,
        "total_segments": len(segments),
    })
    log.info(
        "transcribe_extra.done id=%s segments=%d lang=%s",
        extra_audio_id, len(segments), detected,
    )
    return {
        "extra_audio_id": extra_audio_id,
        "duration": info.duration,
        "language": detected,
        "segments": [s.model_dump() for s in segments],
    }


@router.post("/api/transcribe-extra/{extra_audio_id}/cancel")
def cancel_transcribe_extra(extra_audio_id: str) -> dict:
    """Signal the running transcribe-extra worker to stop after the next
    segment boundary. Mirrors /api/transcribe/{video_id}/cancel."""
    if not EXTRA_ID_RE.match(extra_audio_id):
        raise HTTPException(status_code=400, detail="invalid extra_audio_id")
    flag = _extra_transcribe_cancels.get(extra_audio_id)
    if flag is None:
        return {"ok": True, "cancelled": False}
    flag["v"] = True
    log.info("transcribe_extra.cancel id=%s", extra_audio_id)
    return {"ok": True, "cancelled": True}
