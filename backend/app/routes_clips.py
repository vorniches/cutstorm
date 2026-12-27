"""API: projects made of clips, their media, and their exports."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import threading
import time
import zipfile
from pathlib import Path

from fastapi import APIRouter, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import FileResponse, HTMLResponse
from pydantic import BaseModel, Field, ValidationError, model_validator
from starlette.background import BackgroundTask

from . import clips_export, cuts, export_jobs, light, live, projects, renderer, settings, silence, sound, storage, takes, timeline, ws
from .ingest import add_picture, transcribe_media, transcribe_tasks
from .models import AudioMix, ExportFormat, ExportRequest, ExtraTrackRef, GifQuality, Segment, Trim, Word
from .projects import Output, Project
from .routes_export import _encode_gif, plan_export, render_plan
from .transcribe import probe
from .storage import edit_meta, find_media_file, gif_output_path, output_path, validate_video_id

log = logging.getLogger("cutstorm")
router = APIRouter()

# Progress of exports goes to everyone who listens here.
EXPORTS_CHANNEL = "exports"


# ---------- projects ----------


class SaveProject(BaseModel):
    base_revision: int = Field(ge=0)
    project: Project


def _measured(media_id: str, path: Path) -> dict:
    info = probe(path)
    found = {"fps": [info.fps.numerator, info.fps.denominator] if info.fps else None, "has_audio": info.has_audio, "alpha": info.alpha}
    edit_meta(media_id, lambda d: d.update(probe=found))
    return found


def media_info(media_id: str) -> dict | None:
    data = projects.read_media(media_id)
    path = find_media_file(media_id)
    if data is None or path is None:
        return None
    return {
        "id": media_id,
        "name": data.get("original_filename"),
        "is_audio_only": bool(data.get("is_audio_only")),
        "light": light.light_path(media_id).exists(),
        "live": data.get("live"),
        "picture": bool(data.get("picture")),
        "alpha": False,
        **(data.get("probe") or _measured(media_id, path)),
        **{k: data.get(k) for k in ("duration", "width", "height", "language", "status", "percent", "error")},
        "speech": _speech(data),
        "segments": data.get("segments") or [],
    }


def _speech(data: dict) -> str | None:
    """"found", "none_found", or None when nobody has listened to the end yet."""
    if data.get("speech"):
        return data["speech"]
    if data.get("segments"):
        return "found"
    # Recognised before this was written down.
    listened = data.get("status") == "done" and str(data.get("_cache_key", "")).startswith("{")
    return "none_found" if listened else None


def _load(project_id: str) -> Project:
    validate_video_id(project_id)
    project = projects.load(project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="project not found")
    return project


@router.get("/api/projects")
def list_projects() -> list[dict]:
    found = {p.id: p for p in projects.stored()}
    for f in storage.UPLOADS_DIR.glob("*.json"):
        if storage.VIDEO_ID_RE.match(f.stem) and f.stem not in found:
            try:
                project = projects.load(f.stem)
            except Exception as exc:
                log.warning("projects.skip %s: %s", f.name, exc)
                continue
            if project is not None:
                found[f.stem] = project.model_copy(update={"updated_at": project.updated_at or f.stat().st_mtime})
    out = []
    for p in found.values():
        used = [c.media_id for o in p.outputs for c in o.clips] + [s.media_id for s in p.sources]
        cover = next((m for m in dict.fromkeys(used) if storage.find_media_file(m)), None)
        out.append({
            "id": p.id, "name": p.name, "updated_at": p.updated_at, "cover": cover,
            "outputs": len(p.outputs), "clips": sum(len(o.clips) for o in p.outputs),
            "duration": round(sum(c.out_sec - c.in_sec for o in p.outputs for c in o.clips), 2),
        })
    return sorted(out, key=lambda x: x["updated_at"], reverse=True)


def _media_of(project: Project) -> list[str]:
    """The files of the clips and of what lies over them."""
    return list(dict.fromkeys([*(s.media_id for s in project.sources), *(i.media_id for o in project.outputs for i in o.inserts)]))


@router.get("/api/projects/{project_id}")
def get_project(project_id: str) -> dict:
    project = _load(project_id)
    return {"project": project, "media": {m: media_info(m) for m in _media_of(project)}}


@router.put("/api/projects/{project_id}")
def save_project(project_id: str, req: SaveProject) -> dict:
    validate_video_id(project_id)
    if req.project.id != project_id:
        raise HTTPException(status_code=422, detail="the project has another id")
    try:
        saved = projects.save(req.project, req.base_revision)
    except projects.Conflict:
        raise HTTPException(status_code=409, detail="the project was changed on another device")
    ws.push(f"project-{project_id}", {"phase": "saved", "revision": saved.revision})
    return {"revision": saved.revision, "updated_at": saved.updated_at}


class Editor(BaseModel):
    device: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=80)


# Who edits a project now. The last device to open it does; it tells the one
# before, which saves and steps back.
_editors: dict[str, Editor] = {}


@router.post("/api/projects/{project_id}/editor")
def take_over(project_id: str, req: Editor) -> dict:
    validate_video_id(project_id)
    before = _editors.get(project_id)
    _editors[project_id] = req
    if before is None or before.device == req.device:
        return {"before": None}
    ws.push(f"project-{project_id}", {"phase": "editor", **req.model_dump()})
    return {"before": before.name}


@router.post("/api/projects/{project_id}/editor/released")
def released(project_id: str, req: Editor) -> dict:
    """The device before has saved everything, or closed the project."""
    validate_video_id(project_id)
    current = _editors.get(project_id)
    if current is not None and current.device == req.device:
        del _editors[project_id]
    ws.push(f"project-{project_id}", {"phase": "released", "device": req.device})
    return {"ok": True}


@router.delete("/api/projects/{project_id}")
def delete_project(project_id: str) -> dict:
    """Delete the project, its exports, and the files no other project uses."""
    project = _load(project_id)
    for o in project.outputs:
        export_jobs.cancel(o.id)
        output_path(o.id).unlink(missing_ok=True)
        gif_output_path(o.id).unlink(missing_ok=True)
    if projects.read_media(project_id) is not None and not projects.is_media_only(project_id):
        from .routes_projects import delete_transcript
        delete_transcript(project_id, drop_video=True)
    projects.project_path(project_id).unlink(missing_ok=True)
    media, _tracks, _outputs = projects.references()
    for m in _media_of(project):
        if m not in media and projects.is_media_only(m):
            entry = transcribe_tasks.pop(m, None)
            if entry is not None:
                entry[1]["v"] = True
            projects.delete_media(m)
    tracks = storage.referenced_extra_ids()
    for t in [*(i for s in project.sources for t in s.linked_tracks for i in (t.id, t.raw) if i and i != "source"), *(i for o in project.outputs for t in o.tracks for i in (t.id, t.raw) if i),
              *(e.track_id for o in project.outputs for e in o.effects)]:
        path = storage.find_extra_audio(t)
        if t not in tracks and path is not None:
            path.unlink(missing_ok=True)
            sound.forget(t)
    return {"ok": True}


# ---------- media ----------


# The longest part that is recognised without the filter.
UNFILTERED_SEC = 60


class Transcript(BaseModel):
    segments: list[Segment]


class TranscribeMedia(BaseModel):
    language: str | None = None
    model: str | None = None
    # What the recording should say. It is timed directly when the reader kept to it.
    text: str | None = None
    # Only this part of the file. Words outside of it stay as they are.
    from_sec: float | None = Field(default=None, ge=0)
    to_sec: float | None = Field(default=None, gt=0)
    # Leave out what does not sound like speech. Without this, quiet or noisy words are found, and
    # words that nobody said, so it can only be turned off for a short part.
    filter_silence: bool = True

    @model_validator(mode="after")
    def _part(self):
        if (self.from_sec is None) != (self.to_sec is None):
            raise ValueError("send both from_sec and to_sec, or neither")
        if self.from_sec is not None and self.to_sec - self.from_sec < 0.1:
            raise ValueError("to_sec has to come after from_sec")
        if not self.filter_silence and (self.from_sec is None or self.to_sec - self.from_sec > UNFILTERED_SEC):
            raise ValueError(f"filter_silence can only be turned off for a part of at most {UNFILTERED_SEC} seconds: send from_sec and to_sec")
        return self


class Pauses(BaseModel):
    in_sec: float = Field(ge=0)
    out_sec: float = Field(gt=0)
    track: str = "source"
    segments: list[Segment] | None = None
    threshold_sec: float = Field(default=0.4, ge=0.05, le=5.0)
    padding_sec: float = Field(default=0.08, ge=0.0, le=1.0)


@router.get("/api/media/{media_id}")
def get_media(media_id: str) -> dict:
    validate_video_id(media_id)
    info = live.state(media_id) or media_info(media_id)
    if info is None:
        raise HTTPException(status_code=404, detail="video not found")
    return info


@router.post("/api/pictures")
def post_picture(file: UploadFile = File(...)) -> dict:
    """Take in a picture to be shown over clips. Answers with the media."""
    return get_media(add_picture(file))


class Live(BaseModel):
    """A page to draw, or without one the length and the words of a silent stand-in."""

    name: str = Field(min_length=1, max_length=200)
    page: str | None = None
    values: dict = Field(default_factory=dict)
    duration: float | None = None
    words: list[Word] = Field(default_factory=list)


@router.post("/api/live")
def make_live(req: Live) -> dict:
    """Make a media file. A page is drawn in the background: ask /api/media/<id> how far it is."""
    if (req.page is None) == (req.duration is None):
        raise HTTPException(status_code=422, detail="send either a page or a duration")
    if req.page is not None:
        return get_media(live.start(req.page, req.values, req.name))
    try:
        timing = live.Timing(duration=req.duration, words=req.words)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors()[0]["msg"])
    return get_media(live.make_silence(timing, req.name))


class LiveValues(BaseModel):
    values: dict


@router.post("/api/media/{media_id}/live")
def change_live(media_id: str, req: LiveValues) -> dict:
    """Draw the page of this media again with some of its values changed. Answers with the new media."""
    validate_video_id(media_id)
    made = live.change(media_id, req.values)
    if made is None:
        raise HTTPException(status_code=404, detail="this file was not made from a page")
    return get_media(made)


@router.get("/api/live/{code}")
def get_live_page(code: str) -> HTMLResponse:
    """A page for an iframe of the editor, cut off from everything as it is when it is drawn."""
    found = live.page_for_editor(code)
    if found is None:
        raise HTTPException(status_code=404, detail="no such page")
    return HTMLResponse(found[0], headers=found[1])


@router.get("/api/media/{media_id}/light")
def get_light(media_id: str) -> FileResponse:
    """The small copy for phones. 404 while it is being made; asking starts that."""
    validate_video_id(media_id)
    if not light.ensure(media_id):
        raise HTTPException(status_code=404, detail="not ready yet")
    return FileResponse(light.light_path(media_id), media_type="video/mp4")


@router.get("/api/media/{media_id}/frames/{number}")
def get_frames(media_id: str, number: int) -> FileResponse:
    """Small frames of minute `number`, one per second, ten in a row."""
    validate_video_id(media_id)
    data = projects.read_media(media_id)
    if data is None or data.get("is_audio_only"):
        raise HTTPException(status_code=404, detail="no such video")
    path = light.sheet(media_id, number, float(data.get("duration") or 0))
    if path is None:
        raise HTTPException(status_code=404, detail="past the end of the video")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


@router.put("/api/media/{media_id}/transcript")
def put_transcript(media_id: str, req: Transcript) -> dict:
    validate_video_id(media_id)
    if not edit_meta(media_id, lambda d: d.update(segments=[s.model_dump() for s in req.segments])):
        raise HTTPException(status_code=404, detail="video not found")
    return {"ok": True}


@router.post("/api/media/{media_id}/transcribe")
async def post_transcribe(media_id: str, req: TranscribeMedia) -> dict:
    """Progress and segments go over /ws/progress/<media_id>. When the `status` of the media is "done", its
    `speech` says whether any was found."""
    validate_video_id(media_id)
    part = None if req.from_sec is None else (req.from_sec, req.to_sec)
    return {"started": transcribe_media(media_id, req.language, req.model, req.text, part, req.filter_silence)}


@router.get("/api/media/{media_id}/cuts")
def get_cuts(
    media_id: str, first: float = Query(default=0, ge=0, alias="from"), last: float | None = Query(default=None, gt=0, alias="to"),
    threshold: float = Query(default=0.2, ge=cuts.WEAKEST, le=1),
) -> dict:
    """Where the shots change: `at` and `frame` are those of the first frame of the new shot, `score` tells how large
    the change is. Use `at` for in_sec, or for the out_sec of the shot before it. Dissolves are not found."""
    validate_video_id(media_id)
    data, path = projects.read_media(media_id), find_media_file(media_id)
    if data is None or path is None or data.get("is_audio_only") or data.get("picture"):
        raise HTTPException(status_code=404, detail="no such video")
    last = float(data.get("duration") or 0) if last is None else last
    if last - first > cuts.LONGEST:
        raise HTTPException(status_code=422, detail=f"ask for at most {cuts.LONGEST} seconds at a time, with from and to")
    return cuts.find(media_id, path, first, last, threshold)


class Match(BaseModel):
    """The words of a line, those of a recording, and moments of the line to find in it."""

    line: list[Word]
    recording: list[Word]
    moments: list[float] = Field(default_factory=list)
    # What the line should say.
    text: str | None = Field(default=None, max_length=20000)
    # The edges of the line, and the ones chosen in the recording. They go to each other.
    edges: tuple[float, float] | None = None
    into: tuple[float, float] | None = None


@router.post("/api/match")
def post_match(req: Match) -> list[dict]:
    """Every reading of the line in the recording, in order."""
    return takes.match(req.line, req.recording, req.moments, req.text, req.edges, req.into)


# ---------- sound ----------


def _sound_file(sound_id: str) -> Path:
    """A media file, or a sound that was added to one."""
    validate_video_id(sound_id)
    path = storage.find_extra_audio(sound_id) or find_media_file(sound_id)
    if path is None:
        raise HTTPException(status_code=404, detail="file not found")
    return path


@router.get("/api/sound/{sound_id}")
def get_sound(sound_id: str) -> dict:
    """When somebody speaks in a file (`voice`), and its `loudness` in LUFS."""
    path = _sound_file(sound_id)
    return sound.about(path) if probe(path).has_audio else {"voice": [], "loudness": None}


@router.get("/api/sound/{sound_id}/{number}")
def get_sound_piece(sound_id: str, number: int) -> Response:
    """Five seconds of a file, the first ones being number 0: 48 kHz, two channels, 16 bit, without a header."""
    path = _sound_file(sound_id)
    data = b""
    if number >= 0 and probe(path).has_audio:
        data = sound.decode(path, number * sound.PIECE, sound.PIECE).tobytes()
    return Response(data, media_type="application/octet-stream", headers={"Cache-Control": "private, max-age=86400"})


@router.post("/api/sound/{sound_id}/clean")
def post_clean(sound_id: str) -> dict:
    """Make a cleaner recording of a voice: without rumble and noise, even in level, at -16 LUFS. It is as long as
    the original and in time with it. Answers with the new sound. The original stays."""
    path = _sound_file(sound_id)
    info = probe(path)
    if not info.has_audio:
        raise HTTPException(status_code=422, detail="This file has no sound.")
    made = hashlib.sha256(f"clean 1 {sound_id}".encode()).hexdigest()[:16]
    if storage.find_extra_audio(made) is None:
        part = storage.UPLOADS_DIR / f".incoming-clean-{made}-{time.time_ns()}"
        try:
            sound.clean(path, part)
            part.replace(storage.UPLOADS_DIR / f"extra_{made}.flac")
        finally:
            part.unlink(missing_ok=True)
    file = storage.find_extra_audio(made)
    file.touch()  # its day of grace starts now
    return {"extra_audio_id": made, "duration": probe(file).duration}


class Microphone(BaseModel):
    track: str


@router.post("/api/media/{media_id}/microphone")
def post_microphone(media_id: str, req: Microphone) -> dict:
    """The `offset` of a sound recorded separately from this video."""
    validate_video_id(media_id)
    if not storage.EXTRA_ID_RE.match(req.track):
        raise HTTPException(status_code=400, detail="invalid track id")
    path, track = find_media_file(media_id), storage.find_extra_audio(req.track)
    if path is None or track is None:
        raise HTTPException(status_code=404, detail="file not found")
    found = takes.offset_between(path, track) if probe(path).has_audio else None
    return {"offset": 0.0, "sure": False} if found is None else {"offset": found[0], "sure": found[1]}


@router.get("/api/media/{media_id}/loudness")
def get_loudness(media_id: str) -> dict:
    """How loud the file is, in LUFS. None for silence."""
    validate_video_id(media_id)
    data, path = projects.read_media(media_id), find_media_file(media_id)
    if data is None or path is None:
        raise HTTPException(status_code=404, detail="video not found")
    if "loudness" not in data:
        data["loudness"] = light.loudness(path)
        edit_meta(media_id, lambda d: d.update(loudness=data["loudness"]))
    return {"loudness": data["loudness"]}


@router.post("/api/media/{media_id}/speech")
def post_speech(media_id: str, req: Pauses) -> dict:
    """The parts of a clip that hold speech, in source time: the clip without its pauses."""
    validate_video_id(media_id)
    segments = req.segments
    if segments is None:
        segments = [Segment.model_validate(s) for s in (projects.read_media(media_id) or {}).get("segments", [])]
    words = [w for s in segments for w in s.words if w.end > req.in_sec and w.start < req.out_sec]
    if not words:
        return {"keep": [(req.in_sec, req.out_sec)]}
    spoken = [Segment(start=words[0].start, end=words[-1].end, text="", words=words)]
    keeps = silence.cuts_from_words(spoken, req.threshold_sec, req.padding_sec, req.out_sec)
    clamped = [(max(a, req.in_sec), min(b, req.out_sec)) for a, b in keeps]
    return {"keep": [(a, b) for a, b in clamped if b - a > 0.05]}


# ---------- exports ----------


class ExportOutputs(BaseModel):
    outputs: list[str] | None = None
    format: ExportFormat = "mp4"
    gif_quality: GifQuality = "medium"


# The last export of every output since the server started.
_exports: dict[str, dict] = {}
_export_jobs: dict[str, export_jobs.ExportJob] = {}
_signatures: dict[str, str] = {}
_exports_lock = threading.Lock()


def _report(output_id: str, job: export_jobs.ExportJob, **change) -> None:
    with _exports_lock:
        if _export_jobs.get(output_id) is not job:
            return  # a newer export of the same output has taken over
        record = _exports[output_id] = {**_exports[output_id], **change}
    ws.push(EXPORTS_CHANNEL, {"phase": "export", **record})


def _signature(project: Project, output: Output, watermark: bool) -> str:
    """Changes when a new export of the output would look or sound different."""
    used = {c.media_id for c in output.clips}
    words = [[s.model_dump() for s in _transcripts(project)(m)] for m in sorted(used)] if output.captions.enabled else []
    data = output.model_dump(exclude={"name": True, "even_volume": True, "clips": {"__all__": {"takes": True, "line": True, "moves": {"__all__": {"check", "was"}}}},
                                      "inserts": {"__all__": {"check": True, "name": True, "start": {"was"}, "end": {"was"}}},
                                      "effects": {"__all__": {"check": True, "name": True, "at": {"was"}}}})
    for t in data["tracks"]:
        t.pop("key")
        for end in ("start", "end"):
            if isinstance(t[end], dict):
                t[end].pop("was", None)
    data["watermark"] = watermark
    data["sources"] = [s.model_dump() for s in project.sources if s.media_id in used]
    data["words"] = [words, [s.model_dump() for s in project.track_segments.get(output.captions.track, [])]]
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def _transcripts(project: Project):
    def transcript(media_id: str) -> list[Segment]:
        source = project.source(media_id)
        if source.caption_track != "source":
            return project.track_segments.get(source.caption_track, [])
        return [Segment.model_validate(s) for s in (projects.read_media(media_id) or {}).get("segments") or []]
    return transcript


def one_file_request(project: Project, output: Output) -> ExportRequest | None:
    """The output as an export of one file, which has shorter ways to render it
    (a plain copy, a loop, audio only). None when it needs more than that."""
    clips = timeline.merged(output.clips)
    if len(clips) != 1 or output.inserts or output.effects or not output.plain_sound:
        return None
    clip, source = clips[0], project.source(clips[0].media_id)
    if clip.frame is not None or clip.moves or clip.volume != 1.0 or project.fit_of(clip) or not source.plain_sound(clip.in_sec):
        return None
    captions = output.captions
    own = captions.track == "clips"
    track = source.caption_track if own else captions.track
    segments: list[Segment] = []
    if captions.enabled:
        segments = _transcripts(project)(clip.media_id) if own else project.track_segments.get(track, [])
    return ExportRequest(
        video_id=clip.media_id, segments=segments, subtitle_track=track,
        style=captions.style, position=captions.position, size=captions.size, canvas=output.canvas,
        trim=Trim(in_sec=clip.in_sec, out_sec=clip.out_sec, loop=output.loop),
        audio=AudioMix(source_volume=output.source_volume, extras=[
            ExtraTrackRef(id=t.id, volume=t.volume, name=t.name, duration=t.duration)
            for t in [*source.linked_tracks, *output.tracks]
        ]),
    )


def _render(project: Project, output: Output, fmt: str, quality: str, render_url: str, job: export_jobs.ExportJob, watermark: bool) -> None:
    oid = output.id
    project, output = project.as_heard(output)
    _report(oid, job, state="running")
    last = -1
    drafts = [m for m in dict.fromkeys(x.media_id for x in [*output.clips, *output.inserts]) if live.unfinished(m)]
    # Drawing takes most of the time when there is something to draw.
    drawing = 80 if drafts else 0

    def on_progress(pct: int, stage: str | None = None) -> None:
        nonlocal last
        pct = pct if stage else drawing + pct * (100 - drawing) // 100
        if pct != last:
            last = pct
            _report(oid, job, percent=min(pct, 99), stage=stage)

    out = output_path(oid)
    part = out.with_name(f"{oid}.part.mp4")
    try:
        for i, m in enumerate(drafts):
            job.raise_if_cancelled()
            live.finish(m, job, lambda pct, i=i: on_progress(drawing * (i * 100 + pct) // (100 * len(drafts)), "drawing live clips"))
        job.raise_if_cancelled()
        request = one_file_request(project, output)
        media = storage.find_export_file(request.video_id) if request else None
        if request is not None and media is None:
            raise clips_export.MissingMedia("The video is no longer on the server. Add it again.")
        # What can be seen through needs the background laid under it.
        if request is not None and not probe(media).alpha:
            render_plan(plan_export(request, media), request, part, render_url, on_progress, job, watermark)
        elif output.loop:
            raise ValueError("Loop works with a single clip that has no moves and nothing over it. Turn it off, or leave one clip.")
        else:
            clips_export.render(project, output, _transcripts(project), part, render_url, on_progress, job, watermark)
        if fmt == "gif":
            _encode_gif(part, gif_output_path(oid), quality, job)
        part.replace(out)
        size = (gif_output_path(oid) if fmt == "gif" else out).stat().st_size
        _report(oid, job, state="done", percent=100, bytes=size, finished_at=time.time())
    except Exception as exc:
        if job.cancelled:
            _report(oid, job, state="cancelled")
        else:
            log.exception("exports.failed output=%s", oid)
            detail = getattr(exc, "detail", None) or str(exc)
            _report(oid, job, state="error", error=detail[:600])
    finally:
        part.unlink(missing_ok=True)
        export_jobs.end(job)


@router.post("/api/projects/{project_id}/exports")
def start_exports(project_id: str, req: ExportOutputs, request: Request) -> list[dict]:
    """Queue the outputs of the saved project, all of them unless `outputs` names some."""
    project = _load(project_id)
    wanted = req.outputs if req.outputs is not None else [o.id for o in project.outputs]
    chosen = [project.output(oid) for oid in wanted]
    if not chosen or any(o is None for o in chosen):
        raise HTTPException(status_code=422, detail="no such output in this project")
    if any(not o.clips for o in chosen):
        raise HTTPException(status_code=422, detail="an output without clips cannot be exported")
    render_url = renderer.render_page_url(request.scope.get("server"))
    watermark = settings.watermark()
    records = []
    for output in chosen:
        job = export_jobs.begin(output.id)
        with _exports_lock:
            _export_jobs[output.id] = job
            record = _exports[output.id] = {
                "id": output.id, "project_id": project_id, "name": output.name, "format": req.format,
                "state": "queued", "percent": 0, "error": None, "revision": project.revision,
                "queued_at": time.time(),
            }
            _signatures[output.id] = _signature(project, output, watermark)
        records.append(record)
        ws.push(EXPORTS_CHANNEL, {"phase": "export", **record})
        job.submit(lambda o=output, j=job: _render(project, o, req.format, req.gif_quality, render_url, j, watermark))
    return records


@router.get("/api/exports")
def list_exports(project_id: str | None = None) -> list[dict]:
    """Exports since the server started, and older ones that are still on disk."""
    with _exports_lock:
        found = dict(_exports)
    if project_id is not None:
        project = _load(project_id)
        outputs = project.outputs
        for o in outputs:
            for fmt, path in (("mp4", output_path(o.id)), ("gif", gif_output_path(o.id))):
                if o.id not in found and path.exists():
                    stat = path.stat()
                    found[o.id] = {
                        "id": o.id, "project_id": project_id, "name": o.name, "format": fmt, "state": "done",
                        "percent": 100, "error": None, "bytes": stat.st_size, "finished_at": stat.st_mtime,
                    }
        found = {k: v for k, v in found.items() if v["project_id"] == project_id and k in {o.id for o in outputs}}
        watermark = settings.watermark()
        for oid, record in found.items():
            if oid in _signatures:
                stale = _signatures[oid] != _signature(project, project.output(oid), watermark)
            else:
                stale = record["finished_at"] < project.updated_at
            found[oid] = {**record, "stale": stale}
    return list(found.values())


@router.delete("/api/exports/{output_id}")
def cancel_export_of(output_id: str) -> dict:
    validate_video_id(output_id)
    cancelled = export_jobs.cancel(output_id)
    with _exports_lock:
        waiting = _exports.get(output_id, {}).get("state") == "queued"
        job = _export_jobs.get(output_id)
    if cancelled and waiting and job is not None:
        # It never starts, so nothing else will say so.
        _report(output_id, job, state="cancelled")
        export_jobs.end(job)
    return {"cancelled": cancelled}


def _file_name(name: str) -> str:
    stem = re.sub(r"\.(mp4|mov|mkv|webm|avi|gif)$", "", name.strip(), flags=re.I)
    return re.sub(r'[\x00-\x1f/\\:*?"<>|\s]+', " ", stem).strip(" .")[:120] or "video"


@router.get("/api/projects/{project_id}/download")
async def download(project_id: str, output: str | None = None, format: ExportFormat = "mp4") -> FileResponse:
    """One finished output, or all of them in a ZIP."""
    project = await asyncio.to_thread(_load, project_id)
    path_of = gif_output_path if format == "gif" else output_path
    ready = [(o, path_of(o.id)) for o in project.outputs if output in (None, o.id) and path_of(o.id).exists()]
    if not ready:
        raise HTTPException(status_code=404, detail="nothing exported yet")
    if output is not None:
        o, path = ready[0]
        return FileResponse(path, media_type="image/gif" if format == "gif" else "video/mp4",
                            filename=f"{_file_name(o.name)}.{format}")
    archive = storage.OUTPUTS_DIR / f".zip-{project_id}-{time.time_ns()}.zip"
    await asyncio.to_thread(_zip, archive, ready, format)
    return FileResponse(archive, media_type="application/zip", filename=f"{_file_name(project.name)}.zip",
                        background=BackgroundTask(archive.unlink, missing_ok=True))


def _zip(archive: Path, files: list[tuple[Output, Path]], ext: str) -> None:
    used: set[str] = set()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_STORED) as z:
        for o, path in files:
            base = _file_name(o.name)
            name, n = base, 2
            while name.lower() in used:
                name, n = f"{base} ({n})", n + 1
            used.add(name.lower())
            z.write(path, f"{name}.{ext}")
