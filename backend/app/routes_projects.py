"""API: saved projects, disk usage, and creating a project in one call."""
from __future__ import annotations

import asyncio
import json
import logging
import time

from fastapi import APIRouter, File, Form, HTTPException, UploadFile

from . import light, projects, storage
from .cleanup import sweep_orphans
from .ingest import finalize_uploaded_media, receive_upload, store_extra_audio, transcribe_tasks
from .models import (
    ProjectManifest,
    Segment,
    TranscribeResponse,
    TranscriptSummary,
    UpdateSegmentsRequest,
)
from .presets import PRESETS, preset_project
from .routes_media import peaks_cache
from .storage import (
    AUDIO_EXTS,
    VIDEO_EXTS,
    VIDEO_ID_RE,
    ass_path,
    atomic_write_text,
    dir_size_bytes,
    edit_meta,
    ext_from_filename,
    find_extra_audio,
    find_media_file,
    gif_output_path,
    meta_lock,
    meta_path,
    output_path,
    find_preview,
    referenced_extra_ids,
    update_meta,
    validate_video_id,
)
from .transcribe import transcribe_stream

log = logging.getLogger("cutstorm")
router = APIRouter()


@router.get("/api/transcripts", response_model=list[TranscriptSummary])
def list_transcripts() -> list[TranscriptSummary]:
    out: list[TranscriptSummary] = []
    for f in storage.UPLOADS_DIR.glob("*.json"):
        try:
            data = json.loads(f.read_text())
            if data.get("media_only"):
                continue
            out.append(
                TranscriptSummary(
                    video_id=data.get("video_id", f.stem),
                    original_filename=data.get("original_filename"),
                    language=data.get("language"),
                    model=data.get("model"),
                    duration=float(data.get("duration", 0.0)),
                    width=int(data.get("width", 0)),
                    height=int(data.get("height", 0)),
                    segments_count=len(data.get("segments", [])),
                    updated_at=f.stat().st_mtime,
                    is_audio_only=bool(data.get("is_audio_only", False)),
                )
            )
        except Exception as exc:
            log.warning("transcripts.list skip %s: %s", f.name, exc)
    out.sort(key=lambda x: x.updated_at, reverse=True)
    return out


def _one_file_form(project_id: str) -> dict | None:
    """The state of a saved project of clips in the form of this API. None when
    the project was never saved in the new form."""
    if not projects.project_path(project_id).exists():
        return None
    project = projects.load(project_id)
    state = projects.to_state(project) if project else None
    if state is None:
        raise HTTPException(
            status_code=409,
            detail=f"this project has several clips; read it at /api/projects/{project_id} "
                   f"and export it with POST /api/projects/{project_id}/exports",
        )
    return state.model_dump(mode="json", exclude_none=True)


@router.get("/api/transcripts/{video_id}", response_model=TranscribeResponse)
def get_transcript(video_id: str) -> TranscribeResponse:
    validate_video_id(video_id)
    meta = meta_path(video_id)
    if not meta.exists():
        raise HTTPException(status_code=404, detail="transcript not found")
    data = json.loads(meta.read_text())
    data.pop("_cache_key", None)
    state = _one_file_form(video_id)
    if state is not None:
        data["project"] = state
    return TranscribeResponse(**data)


@router.put("/api/transcripts/{video_id}")
def update_transcript(video_id: str, req: UpdateSegmentsRequest) -> dict:
    validate_video_id(video_id)
    changed: list[str] = []
    with projects.projects_lock:
        return _apply_update(video_id, req, changed)


def _apply_update(video_id: str, req: UpdateSegmentsRequest, changed: list[str]) -> dict:
    state = _one_file_form(video_id)

    def apply(data: dict) -> None:
        if state is not None:
            data["project"] = state
        if req.segments is not None:
            data["segments"] = [s.model_dump() for s in req.segments]
            changed.append(f"segments={len(req.segments)}")
        if req.project is not None:
            # Merge into existing project snapshot so partial saves don't wipe
            # fields the client didn't include. Pydantic exclude_none avoids
            # overwriting with Nones from a default-constructed ProjectState.
            data["project"] = {**(data.get("project") or {}), **req.project.model_dump(exclude_none=True)}
            changed.append("project")

    if not edit_meta(video_id, apply):
        raise HTTPException(status_code=404, detail="transcript not found")
    if state is not None and req.project is not None:
        before = projects.load(video_id)
        after = projects.from_media(video_id, projects.read_media(video_id))
        after.name, after.outputs[0].name = before.name, before.outputs[0].name
        projects.write(after.model_copy(update={"revision": before.revision + 1, "updated_at": time.time()}))
    log.info("transcripts.updated video_id=%s changed=%s", video_id, ",".join(changed) or "none")
    return {"ok": True}


@router.delete("/api/transcripts/{video_id}")
def delete_transcript(video_id: str, drop_video: bool = False) -> dict:
    validate_video_id(video_id)

    # Cancel any in-flight whisper for this video_id BEFORE touching disk.
    # Otherwise the bg task re-writes meta half a second later over files
    # we just removed, and we end up with a zombie meta with `pending`
    # status that nothing can clean up.
    entry = transcribe_tasks.pop(video_id, None)
    if entry is not None:
        task, flag = entry
        flag["v"] = True
        if not task.done():
            task.cancel()
            log.info("transcribe.cancelled_by_delete video_id=%s", video_id)

    meta = meta_path(video_id)
    media = find_media_file(video_id)
    out = output_path(video_id)
    ass = ass_path(video_id)

    project = projects.load(video_id)
    other_media = projects.references()[0] if drop_video else set()
    # Read meta BEFORE unlinking it so we know which extra-audio to sweep.
    meta_data: dict = {}
    if meta.exists():
        try:
            meta_data = json.loads(meta.read_text())
        except Exception:
            meta_data = {}

    removed: list[str] = []
    with meta_lock:
        if meta.exists():
            meta.unlink()
            removed.append("meta")
    if projects.project_path(video_id).exists():
        projects.project_path(video_id).unlink()
        removed.append("project")
        other_media = projects.references()[0]
    if video_id in other_media:
        # Another project shows this video: only the project of its own goes.
        drop_video = False
        meta_data.pop("project", None)
        with meta_lock:
            atomic_write_text(meta, json.dumps({**meta_data, "media_only": True}))
    if drop_video and media is not None:
        media.unlink()
        removed.append("video")
    preview = find_preview(video_id)
    if drop_video and preview is not None:
        preview.unlink()
        removed.append("preview")
    if drop_video:
        light.light_path(video_id).unlink(missing_ok=True)
    if out.exists():
        out.unlink()
        removed.append("output")
    gif = gif_output_path(video_id)
    if gif.exists():
        gif.unlink()
        removed.append("gif")
    if ass.exists():
        ass.unlink()
        removed.append("ass")

    for output in project.outputs if project else []:
        for extra in (output_path(output.id), gif_output_path(output.id)):
            extra.unlink(missing_ok=True)

    # Thumbnail sprite sheets — multiple possible per video (different
    # count/width combos are generated on demand by the timeline).
    try:
        for sprite in storage.OUTPUTS_DIR.glob(f"thumbs_{video_id}_*.jpg"):
            sprite.unlink()
            removed.append("thumb")
    except Exception:  # pragma: no cover
        pass

    # URL cache entries that pointed at this video_id.
    try:
        cache_dir = storage.UPLOADS_DIR / "url_cache"
        if cache_dir.exists():
            for entry in cache_dir.glob("*.json"):
                try:
                    data = json.loads(entry.read_text())
                except Exception:
                    continue
                if data.get("video_id") == video_id:
                    entry.unlink()
                    removed.append("url_cache")
    except Exception:  # pragma: no cover
        pass

    # In-memory peaks cache — drop any entries keyed by this video.
    for key in [k for k in list(peaks_cache.keys()) if k[0] == f"v:{video_id}"]:
        peaks_cache.pop(key, None)

    # Extra audio: collect ALL ids this project owns (legacy single field
    # plus the multi-track `extras` list), and drop the file for any id
    # that no OTHER project still references.
    audio_meta = (meta_data.get("project") or {}).get("audio") or {}
    extra_ids_owned: list[str] = []
    legacy_extra = audio_meta.get("extra_audio_id")
    if legacy_extra:
        extra_ids_owned.append(legacy_extra)
    for entry in audio_meta.get("extras") or []:
        if isinstance(entry, dict) and entry.get("id"):
            extra_ids_owned.append(entry["id"])
        elif isinstance(entry, str):
            extra_ids_owned.append(entry)
    if extra_ids_owned:
        still_referenced = referenced_extra_ids()
        for eid in extra_ids_owned:
            if eid in still_referenced:
                continue
            for ext in AUDIO_EXTS:
                p = storage.UPLOADS_DIR / f"extra_{eid}.{ext}"
                if p.exists():
                    p.unlink()
                    removed.append("extra_audio")
                    break

    log.info("transcripts.deleted video_id=%s removed=%s", video_id, removed)
    return {"ok": True, "removed": removed}


@router.get("/api/storage")
def storage_info() -> dict:
    """Report disk usage for the /data subdirectories and a count of
    recognised projects. Used by the Sidebar to show the "Using N GB"
    indicator and drive the Clean-up button."""
    uploads = dir_size_bytes(storage.UPLOADS_DIR)
    outputs = dir_size_bytes(storage.OUTPUTS_DIR)
    models = dir_size_bytes(storage.MODELS_DIR)
    projects = 0
    try:
        projects = sum(
            1 for f in storage.UPLOADS_DIR.glob("*.json") if VIDEO_ID_RE.match(f.stem)
        )
    except Exception:  # pragma: no cover
        pass
    return {
        "uploads_bytes": uploads,
        "outputs_bytes": outputs,
        "models_bytes": models,
        "total_bytes": uploads + outputs + models,
        "projects": projects,
    }


@router.post("/api/storage/sweep-now")
def storage_sweep_now() -> dict:
    """Run the orphan + stale sweep immediately and return the counts."""
    return sweep_orphans()


@router.get("/api/presets")
def api_presets() -> dict:
    """Saved project presets (style, placement, canvas) by name."""
    return {name: preset_project(name) for name in PRESETS}


@router.post("/api/projects")
async def api_create_project(
    video: UploadFile = File(...),
    tracks: list[UploadFile] = File(default=[]),
    manifest: str = Form(default="{}"),
) -> dict:
    """Create a ready-to-edit project in one call: a video, extra audio
    tracks (voice, effects, music...), subtitles transcribed from the chosen
    track, and the style/canvas of a preset. The whole state lives on the
    server; `url` opens it in the editor.

    `manifest` (JSON): {name?, preset?, language?, model?, subtitles?,
    source_volume?, tracks: [{role, volume}], segments?} with one `tracks`
    entry per uploaded track, in order. `subtitles` names a track role,
    "source" for the video's own audio, or null for none. `segments`
    ([{start, end, text, words}]) are ready subtitles for that track: they
    are used as they are instead of transcribing."""
    try:
        spec = ProjectManifest.model_validate_json(manifest)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"invalid manifest: {exc}")
    if len(spec.tracks) not in (0, len(tracks)):
        raise HTTPException(status_code=422, detail=f"manifest lists {len(spec.tracks)} tracks, {len(tracks)} uploaded")
    if spec.preset is not None and spec.preset not in PRESETS:
        raise HTTPException(status_code=422, detail=f"unknown preset {spec.preset!r} (known: {sorted(PRESETS)})")
    roles = [t.role for t in spec.tracks] or ["extra"] * len(tracks)
    if spec.subtitles not in (None, "source") and spec.subtitles not in roles:
        raise HTTPException(status_code=422, detail=f"no track with role {spec.subtitles!r} for subtitles")

    ext = ext_from_filename(video.filename)
    if ext not in VIDEO_EXTS:
        raise HTTPException(status_code=415, detail=f"unsupported video type: .{ext}")
    tmp = await asyncio.to_thread(receive_upload, video, "project")
    base = await finalize_uploaded_media(
        tmp_path=tmp, ext=ext, filename=spec.name or video.filename,
        language=spec.language, model=spec.model, generate_subs=False, jid=None,
        from_editor=False,
    )
    video_id = base.video_id

    stored = [await asyncio.to_thread(store_extra_audio, f) for f in tracks]
    volumes = [t.volume for t in spec.tracks] or [1.0] * len(tracks)
    track_info = [
        {"role": role, "id": s.extra_audio_id, "name": role if s.name.rsplit(".", 1)[0] == role else f"{role} – {s.name}", "duration": s.duration, "volume": vol}
        for role, s, vol in zip(roles, stored, volumes)
    ]

    # Subtitles: whisper on the chosen track.
    segments: list[Segment] = []
    subtitle_track = "source"
    detected = None
    if spec.subtitles is not None:
        if spec.subtitles == "source":
            path = find_media_file(video_id)
        else:
            chosen = next(t for t in track_info if t["role"] == spec.subtitles)
            subtitle_track = chosen["id"]
            path = find_extra_audio(chosen["id"])
        if spec.segments is not None:
            segments, detected = spec.segments, spec.language
        else:
            segments, detected = await asyncio.to_thread(
                transcribe_stream, path, language=spec.language, model_name=spec.model,
            )

    project = preset_project(spec.preset) if spec.preset else {"use_subs": True}
    project.update({
        "audio": {
            "source_volume": spec.source_volume,
            "extras": [{k: t[k] for k in ("id", "volume", "name", "duration")} for t in track_info],
        },
        "subtitle_track": subtitle_track,
        "extra_segments": (
            {subtitle_track: [s.model_dump() for s in segments]} if subtitle_track != "source" else {}
        ),
        "updated_at": time.time(),
    })
    patch: dict = {"project": project, "status": "done", "percent": 100}
    if subtitle_track == "source" and spec.subtitles is not None:
        patch["segments"] = [s.model_dump() for s in segments]
        patch["language"] = detected
        patch["speech"] = "found" if segments else "none_found"
    if spec.name:
        patch["original_filename"] = spec.name
    with projects.projects_lock:
        update_meta(video_id, {**patch, "media_only": False})
        # Clips made in the editor belong to the project this one replaces.
        projects.project_path(video_id).unlink(missing_ok=True)
    log.info(
        "projects.created video_id=%s tracks=%d subtitles=%s segments=%d preset=%s",
        video_id, len(track_info), subtitle_track, len(segments), spec.preset,
    )
    return {
        "video_id": video_id,
        "url": f"/?project={video_id}",
        "tracks": track_info,
        "subtitle_track": subtitle_track,
        "language": detected,
        "speech": None if spec.subtitles is None else "found" if segments else "none_found",
        "segments": len(segments),
        "words": sum(len(s.words) for s in segments),
    }
