"""API: the media the editor shows (video, sound, waveforms, thumbnails, fonts)."""
from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from . import peaks as peaks_mod, storage, thumbnails as thumbs_mod
from .ingest import preview_missing, store_extra_audio
from .models import ExtraAudioResponse
from .storage import (
    MIME_BY_EXT,
    find_extra_audio,
    find_media_file,
    find_preview,
    validate_video_id,
)
from .transcribe import probe

log = logging.getLogger("cutstorm")
router = APIRouter()

FONTS_DIR = Path(os.environ.get("FONTS_DIR", "/usr/share/fonts/cutstorm"))

FONTS_MANIFEST = Path(os.environ.get("FONTS_MANIFEST", "/opt/cutstorm/fonts-src/manifest.json"))
_CATEGORY_ORDER = ["display", "sans", "geometric", "serif", "handwritten", "cjk"]


@router.get("/api/fonts")
def api_fonts() -> dict:
    """Return the curated font list for the picker UI. Each entry carries the
    family name, category, scripts, and a URL to the primary file so the
    frontend can register @font-face dynamically."""
    try:
        data = json.loads(FONTS_MANIFEST.read_text())
    except Exception as exc:
        log.warning("fonts.manifest_unreadable path=%s err=%s", FONTS_MANIFEST, exc)
        return {"fonts": []}
    out: list[dict] = []
    for f in data.get("fonts", []):
        files = f.get("files", [])
        if not files:
            continue
        # Skip entries whose primary file isn't on disk (e.g. failed download).
        primary = files[0]
        if not (FONTS_DIR / primary).exists():
            log.warning("fonts.missing family=%s file=%s", f.get("family"), primary)
            continue
        out.append({
            "family": f["family"],
            "category": f.get("category", "sans"),
            "scripts": f.get("scripts", ["latin"]),
            "url": f"/fonts/{primary}",
        })
    out.sort(key=lambda x: (
        _CATEGORY_ORDER.index(x["category"]) if x["category"] in _CATEGORY_ORDER else len(_CATEGORY_ORDER),
        x["family"].lower(),
    ))
    return {"fonts": out}


@router.get("/api/video/{video_id}")
def api_video(video_id: str) -> FileResponse:
    validate_video_id(video_id)
    preview = find_preview(video_id)
    if preview is not None:
        return FileResponse(preview, media_type=MIME_BY_EXT[preview.suffix[1:]])
    path = find_media_file(video_id)
    if path is None:
        raise HTTPException(status_code=404, detail="video not found")
    ext = path.suffix.lstrip(".").lower()
    mime = MIME_BY_EXT.get(ext, "application/octet-stream")
    preview_missing(video_id, path)
    return FileResponse(path, media_type=mime)


@router.post("/api/extra-audio", response_model=ExtraAudioResponse)
async def api_extra_audio(
    file: UploadFile = File(...),
) -> ExtraAudioResponse:
    """Upload an extra audio track for the mix. Video files rejected."""
    return await asyncio.to_thread(store_extra_audio, file)


peaks_cache: dict[tuple[str, int], list[float]] = {}


async def _peaks_for(path: Path, cache_key: tuple[str, int], bins: int) -> list[float]:
    if cache_key in peaks_cache:
        return peaks_cache[cache_key]
    try:
        values = await asyncio.to_thread(peaks_mod.compute_peaks, path, bins)
    except Exception as exc:
        log.warning("peaks.compute failed id=%s err=%s", cache_key[0], exc)
        values = []
    peaks_cache[cache_key] = values
    return values


@router.get("/api/thumbnails/{video_id}")
async def api_thumbnails(
    video_id: str,
    count: int = Query(default=40, ge=4, le=120),
    width: int = Query(default=160, ge=40, le=320),
) -> FileResponse:
    """Return a JPEG sprite sheet of `count` evenly-spaced thumbnails."""
    validate_video_id(video_id)
    media = find_media_file(video_id)
    if media is None:
        raise HTTPException(status_code=404, detail="video not found")
    sprite = thumbs_mod.sprite_path(storage.OUTPUTS_DIR, video_id, count, width)
    if not sprite.exists():
        info = probe(media)
        if info.is_audio_only:
            raise HTTPException(status_code=400, detail="audio-only file has no frames")
        try:
            await asyncio.to_thread(
                thumbs_mod.build_sprite, media, info.duration, sprite, count, width,
            )
        except Exception as exc:
            log.warning("thumbnails.build failed id=%s err=%s", video_id, exc)
            raise HTTPException(status_code=500, detail=f"thumb build failed: {exc}")
    return FileResponse(
        sprite,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/api/peaks/extra/{extra_id}")
async def api_peaks_extra(
    extra_id: str,
    bins: int = Query(default=500, ge=16, le=4000),
) -> JSONResponse:
    """Waveform peaks for an extra audio track uploaded via /api/extra-audio."""
    extra = find_extra_audio(extra_id)
    if extra is None:
        raise HTTPException(status_code=404, detail="extra audio not found")
    values = await _peaks_for(extra, (f"e:{extra_id}", bins), bins)
    return JSONResponse({"peaks": values})


@router.get("/api/extra-audio/{extra_id}")
def api_extra_audio_file(extra_id: str) -> FileResponse:
    """Serve the raw extra-audio file. Used by the preview's WebAudio graph
    after a page reload, when the in-memory blob URL is gone but the project
    still references the upload by id."""
    extra = find_extra_audio(extra_id)
    if extra is None:
        raise HTTPException(status_code=404, detail="extra audio not found")
    ext = extra.suffix.lstrip(".").lower()
    mime = MIME_BY_EXT.get(ext, "application/octet-stream")
    return FileResponse(extra, media_type=mime)


@router.get("/api/extra-audio/{extra_id}/info")
def api_extra_audio_info(extra_id: str) -> dict:
    """Lightweight metadata for the extra-audio file: duration and file
    extension. Used by the editor on project-load to rehydrate the trim
    bar's waveform width and the toolbar's track label without forcing the
    user to re-upload."""
    extra = find_extra_audio(extra_id)
    if extra is None:
        raise HTTPException(status_code=404, detail="extra audio not found")
    info = probe(extra)
    return {
        "extra_audio_id": extra_id,
        "duration": info.duration,
        "ext": extra.suffix.lstrip(".").lower(),
    }


@router.get("/api/peaks/{video_id}")
async def api_peaks(
    video_id: str,
    bins: int = Query(default=500, ge=16, le=4000),
) -> JSONResponse:
    """Waveform peaks for a source video/audio file (downsampled, [0, 1])."""
    validate_video_id(video_id)
    media = find_media_file(video_id)
    if media is None:
        raise HTTPException(status_code=404, detail="video not found")
    values = await _peaks_for(media, (f"v:{video_id}", bins), bins)
    return JSONResponse({"peaks": values})
