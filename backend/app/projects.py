"""Projects made of clips: the model, its files, and what older projects become.

A project has sources (media files) and outputs (the videos made from them); an
output is a list of clips. Projects live in `projects/<id>.json` next to the
uploads. The transcript stays with the media file, in source time.
"""
from __future__ import annotations

import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, Field, model_validator

from . import light, storage
from .models import AudioMix, Canvas, ExtraTrackRef, Position, ProjectState, Segment, Size, Style, Trim

log = logging.getLogger("cutstorm")

ID = r"^[a-f0-9]{16}$"
# A track recorded for a video is as long as the video, give or take this much.
LINKED_TOLERANCE_SEC = 0.5

projects_lock = threading.RLock()


class Was(BaseModel):
    """Where something was before its word went missing."""
    media_id: str = Field(pattern=ID)
    at: float = Field(ge=0.0)


class Pin(BaseModel):
    """A moment of a clip as a time in its source, so cutting around it does not move it."""
    clip: str = Field(min_length=1, max_length=64)
    at: float = Field(ge=0.0)
    # Set while its place is a guess: there it goes back to when the old take returns.
    was: Was | None = None


Seconds = Annotated[float, Field(ge=0.0)]


class Track(BaseModel):
    id: str = Field(pattern=ID)
    name: str | None = None
    duration: float | None = None
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    # Only for linked tracks: a time of the video plus this is the same moment of the track.
    offset: float = 0.0
    # Tells it from others made of the same file. Without one, the file does.
    key: str | None = Field(default=None, pattern=ID)
    # Not heard, neither here nor in the export. It keeps its volume.
    muted: bool = False
    # Of a cleaned voice: the track it was made from, or "source" for the sound of the video.
    raw: str | None = Field(default=None, pattern=r"^(source|[a-f0-9]{16})$")
    # The rest is only for sound under a whole output. Music steps back under a voice; clips always are one.
    role: Literal["voice", "music"] | None = None
    # When it is heard: a moment of a clip, or seconds of the output. No end: as long as there is sound.
    start: Pin | Seconds = 0.0
    end: Pin | Seconds | None = None
    # Where in the file it begins, and whether it begins again when the file is over.
    in_sec: float = Field(default=0.0, ge=0.0)
    loop: bool = False
    fade_in: float = Field(default=0.0, ge=0.0, le=60.0)
    fade_out: float = Field(default=0.0, ge=0.0, le=60.0)
    # By how many dB it steps back while somebody speaks.
    duck: float = Field(default=0.0, ge=0.0, le=60.0)

    @property
    def plain(self) -> bool:
        """It just plays from the beginning to the end."""
        return self.start == 0 and self.end is None and not (self.in_sec or self.loop or self.fade_in or self.fade_out or self.duck)


class Fit(BaseModel):
    """How a recording is shifted and enlarged so that it lies where another picture did. What the frame and its
    moves do comes on top of it."""
    # In widths and heights of the picture.
    x: float = Field(default=0.0, ge=-1.0, le=1.0)
    y: float = Field(default=0.0, ge=-1.0, le=1.0)
    # Around the middle.
    scale: float = Field(default=1.0, ge=0.25, le=4.0)


class Source(BaseModel):
    media_id: str = Field(pattern=ID)
    name: str | None = None
    # Sound recorded for this video: it is cut together with the picture.
    linked_tracks: list[Track] = Field(default_factory=list)
    # Whose words its captions show: "source" or the id of a linked track.
    caption_track: str = "source"
    # Of the file's own sound. 0 when a separate microphone replaces it.
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    # Of everything cut from this file, unless a clip has its own.
    fit: Fit | None = None

    def plain_sound(self, in_sec: float) -> bool:
        """The one-file form can say how it sounds: linked tracks start with the clip."""
        return self.volume == 1.0 and not any(t.offset or t.raw or in_sec > 0 for t in self.linked_tracks)


class Frame(BaseModel):
    """How a clip sits in the canvas. `x`/`y` say which part stays visible, 0..100."""
    mode: Literal["fill", "fit"] = "fill"
    x: float = Field(default=50.0, ge=0.0, le=100.0)
    y: float = Field(default=50.0, ge=0.0, le=100.0)
    zoom: float = Field(default=1.0, ge=1.0, le=8.0)


class Move(BaseModel):
    """A move of the frame of a clip, from wherever it is at that moment."""
    id: str = Field(min_length=1, max_length=64)
    # When it begins, as a time in the source of the clip.
    at: float = Field(ge=0.0)
    # In seconds; 0 is a jump. "next": until the next move begins, or the clip ends.
    duration: Literal["next"] | Annotated[float, Field(ge=0.0, le=600.0)] = 0.5
    # Where it arrives.
    frame: Frame
    curve: Literal["smooth", "out", "linear"] = "smooth"
    # Its word was missing in a new take.
    check: bool = False
    was: Was | None = None


class Take(BaseModel):
    """Another recording that can stand in the place of a clip."""
    media_id: str = Field(pattern=ID)
    in_sec: float = Field(ge=0.0)
    out_sec: float = Field(gt=0.0)
    # Only when it differs from the one of its source.
    fit: Fit | None = None

    @model_validator(mode="after")
    def _range(self) -> "Take":
        if self.out_sec <= self.in_sec:
            raise ValueError(f"take: out_sec {self.out_sec} <= in_sec {self.in_sec}")
        return self


class Clip(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    media_id: str = Field(pattern=ID)
    in_sec: float = Field(ge=0.0)
    out_sec: float = Field(gt=0.0)
    volume: float = Field(default=1.0, ge=0.0, le=4.0)
    # None: follow the canvas, as projects always did.
    frame: Frame | None = None
    # What the frame does from there on. Moves before `in_sec` have already happened.
    moves: list[Move] = Field(default_factory=list)
    # The other takes; the one in use is the clip itself.
    takes: list[Take] = Field(default_factory=list)
    # In the place of the one its source has.
    fit: Fit | None = None
    # What should be said here, spelled as it should be.
    line: str | None = Field(default=None, max_length=20000)

    @model_validator(mode="after")
    def _range(self) -> "Clip":
        if self.out_sec <= self.in_sec:
            raise ValueError(f"clip {self.id}: out_sec {self.out_sec} <= in_sec {self.in_sec}")
        return self


class Captions(BaseModel):
    enabled: bool = True
    # "clips": every clip shows the words of its source. Otherwise the id of one of
    # the output's tracks, whose words run in output time.
    track: str = "clips"
    style: Style = Field(default_factory=Style)
    position: Position = Field(default_factory=Position)
    size: Size = Field(default_factory=Size)


class Motion(BaseModel):
    """How an insert comes into the picture or leaves it."""
    kind: Literal["fade", "fly", "zoom"] = "fade"
    duration: float = Field(default=0.4, gt=0.0, le=5.0)
    # Where it flies in from, or out to.
    side: Literal["left", "right", "top", "bottom"] = "right"


class Insert(BaseModel):
    """A picture or a video over the clips."""
    id: str = Field(min_length=1, max_length=64)
    # Need not be one of the project's sources.
    media_id: str = Field(pattern=ID)
    name: str | None = None
    start: Pin
    # A moment too, or "next": when the next insert starts, or a number of seconds.
    end: Pin | Literal["next"] | Annotated[float, Field(gt=0)]
    # Where a video starts to play, and how loud it is.
    in_sec: float = Field(default=0.0, ge=0.0)
    volume: float = Field(default=0.0, ge=0.0, le=1.0)
    # `size` 1 fills the frame or fits into it; `x`/`y` (0..100) share out the room that is
    # left, or say which part of what overflows is seen.
    mode: Literal["fill", "fit"] = "fit"
    size: float = Field(default=1.0, ge=0.05, le=8.0)
    x: float = Field(default=50.0, ge=0.0, le=100.0)
    y: float = Field(default=50.0, ge=0.0, le=100.0)
    # The clips are not seen around it.
    backdrop: bool = True
    # It has arrived at `start` and begins to leave at `end`: the motions lie outside of the two.
    enter: Motion | None = None
    leave: Motion | None = None
    # By how much it grows while it is seen.
    push: float = Field(default=0.0, ge=0.0, le=1.0)
    # Its word was missing in a new take: somebody should look where it is now.
    check: bool = False


class Effect(BaseModel):
    """A short sound at a moment of a clip."""
    id: str = Field(min_length=1, max_length=64)
    track_id: str = Field(pattern=ID)
    name: str | None = None
    duration: float | None = None
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    at: Pin
    # The sound starts this much earlier, so that its hit falls on the moment.
    lead: float = Field(default=0.0, ge=0.0)
    check: bool = False


class Output(BaseModel):
    id: str = Field(pattern=ID)
    name: str = Field(default="Video", max_length=200)
    clips: list[Clip] = Field(default_factory=list)
    canvas: Canvas = Field(default_factory=Canvas)
    captions: Captions = Field(default_factory=Captions)
    # Sound laid under the whole output.
    tracks: list[Track] = Field(default_factory=list)
    source_volume: float = Field(default=1.0, ge=0.0, le=2.0)
    source_muted: bool = False
    loop: bool = False
    watermark: bool = True
    # New clips get the volume that makes them as loud as the others.
    even_volume: bool = False
    # What lies over the clips. An item pinned to a clip that is not there is left out.
    inserts: list[Insert] = Field(default_factory=list)
    effects: list[Effect] = Field(default_factory=list)
    # Bring the finished sound to this loudness, in LUFS. -14 is what YouTube plays at.
    loudness: float | None = Field(default=None, ge=-40.0, le=-6.0)

    @model_validator(mode="after")
    def _keys(self) -> "Output":
        """The same file twice: the later one gets a key, the same one every time."""
        taken: set[str] = set()
        for t in self.tracks:
            n = 0
            while (t.key or t.id) in taken:
                n += 1
                t.key = f"{(int(t.id, 16) + n) % 16 ** 16:016x}"
            taken.add(t.key or t.id)
        return self

    @property
    def muted(self) -> bool:
        return self.source_muted or any(t.muted for t in self.tracks)

    @property
    def plain_sound(self) -> bool:
        return self.loudness is None and all(t.plain for t in self.tracks)


class Project(BaseModel):
    version: Literal[2] = 2
    id: str = Field(pattern=ID)
    name: str = Field(default="Untitled", max_length=300)
    revision: int = 0
    updated_at: float = 0.0
    # Which save made this revision: a device that never got the answer asks again.
    save_id: str | None = Field(default=None, max_length=64)
    preset: str | None = None
    sources: list[Source] = Field(default_factory=list)
    outputs: list[Output] = Field(default_factory=list)
    # Transcripts of linked tracks (source time) and output tracks (output time).
    track_segments: dict[str, list[Segment]] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _references(self) -> "Project":
        known = {s.media_id for s in self.sources}
        for output in self.outputs:
            for clip in output.clips:
                if clip.media_id not in known:
                    raise ValueError(f"clip {clip.id} uses media {clip.media_id}, which is not in the project")
                for take in clip.takes:
                    if take.media_id not in known:
                        raise ValueError(f"a take of clip {clip.id} uses media {take.media_id}, which is not in the project")
        ids = [o.id for o in self.outputs]
        if len(ids) != len(set(ids)):
            raise ValueError("two outputs have the same id")
        return self

    def source(self, media_id: str) -> Source:
        return next(s for s in self.sources if s.media_id == media_id)

    def fit_of(self, clip: Clip) -> Fit | None:
        return clip.fit or self.source(clip.media_id).fit

    def as_heard(self, output: Output) -> tuple["Project", Output]:
        """What is muted has no volume."""
        def quiet(tracks: list[Track]) -> list[Track]:
            return [t.model_copy(update={"volume": 0.0}) if t.muted else t for t in tracks]
        sources = [s.model_copy(update={"linked_tracks": quiet(s.linked_tracks)}) for s in self.sources]
        heard = output.model_copy(update={"tracks": quiet(output.tracks), **({"source_volume": 0.0} if output.source_muted else {})})
        return self.model_copy(update={"sources": sources}), heard

    def output(self, output_id: str) -> Output | None:
        return next((o for o in self.outputs if o.id == output_id), None)


class Conflict(Exception):
    """The project was changed by somebody else since it was read."""


# ---------- files ----------


def projects_dir() -> Path:
    return storage.UPLOADS_DIR.parent / "projects" if "PROJECTS_DIR" not in os.environ else Path(os.environ["PROJECTS_DIR"])


def project_path(project_id: str) -> Path:
    return projects_dir() / f"{project_id}.json"


def read_media(media_id: str) -> dict | None:
    """Description and transcript of a media file."""
    try:
        return json.loads(storage.meta_path(media_id).read_text())
    except (OSError, ValueError):
        return None


def load(project_id: str) -> Project | None:
    """The project, converted when it is from before clips. Reading writes nothing."""
    try:
        return Project.model_validate_json(project_path(project_id).read_text())
    except FileNotFoundError:
        pass
    media = read_media(project_id)
    if media is None or media.get("media_only"):
        return None
    return from_media(project_id, media)


def save(project: Project, base_revision: int) -> Project:
    """Write the project if nobody changed it since `base_revision`."""
    with projects_lock:
        current = load(project.id)
        # Whoever read the project sends its save_id back with a change of their own.
        if current and project.save_id and current.save_id == project.save_id and base_revision != current.revision:
            return current
        if (current.revision if current else 0) != base_revision:
            raise Conflict(project.id)
        saved = project.model_copy(update={"revision": base_revision + 1, "updated_at": time.time()})
        write(saved)
    return saved


def write(project: Project) -> None:
    path = project_path(project.id)
    path.parent.mkdir(parents=True, exist_ok=True)
    storage.atomic_write_text(path, project.model_dump_json())


def stored() -> list[Project]:
    out = []
    for f in projects_dir().glob("*.json"):
        try:
            out.append(Project.model_validate_json(f.read_text()))
        except Exception as exc:
            log.warning("projects.skip %s: %s", f.name, exc)
    return out


def references() -> tuple[set[str], set[str], set[str]]:
    """Ids of the media, the audio tracks and the outputs that projects use."""
    media: set[str] = set()
    tracks: set[str] = set()
    outputs: set[str] = set()
    for p in stored():
        for s in p.sources:
            media.add(s.media_id)
            tracks.update(i for t in s.linked_tracks for i in (t.id, t.raw) if i and i != "source")
        for o in p.outputs:
            outputs.add(o.id)
            tracks.update(i for t in o.tracks for i in (t.id, t.raw) if i)
            media.update(i.media_id for i in o.inserts)
            tracks.update(e.track_id for e in o.effects)
    return media, tracks, outputs


def is_media_only(media_id: str) -> bool:
    """The file was taken in for projects of clips and is no project itself."""
    return bool((read_media(media_id) or {}).get("media_only"))


def delete_media(media_id: str) -> None:
    """Remove a media file with everything made from it."""
    with storage.meta_lock:
        storage.meta_path(media_id).unlink(missing_ok=True)
    media = storage.find_media_file(media_id)
    if media is not None:
        media.unlink()
    for ext in ("mp4", "webm"):
        storage.preview_path(media_id, ext).unlink(missing_ok=True)
        storage.final_path(media_id, ext).unlink(missing_ok=True)
    light.light_path(media_id).unlink(missing_ok=True)
    (storage.OUTPUTS_DIR / f"sound_{media_id}.json").unlink(missing_ok=True)
    for sheet in storage.OUTPUTS_DIR.glob(f"thumbs_{media_id}_*.jpg"):
        sheet.unlink(missing_ok=True)


# ---------- projects from before clips ----------


def from_media(project_id: str, media: dict) -> Project:
    """A one-file project as one source, one output and one clip."""
    state = ProjectState.model_validate(media.get("project") or {})
    duration = float(media.get("duration") or 0.0)
    trim = state.trim_range or Trim()
    audio = state.audio or AudioMix()
    in_sec = trim.in_sec if trim.in_sec < duration else 0.0
    out_sec = min(trim.out_sec, duration) if trim.out_sec > in_sec else duration
    tracks = [Track(id=e.id, name=e.name, duration=e.duration, volume=e.volume) for e in audio.extras]
    linked = [
        t for t in tracks
        if in_sec == 0 and not trim.loop and t.duration and abs(t.duration - duration) <= LINKED_TOLERANCE_SEC
    ]
    laid = [t for t in tracks if t not in linked]

    segments = state.extra_segments or {}
    if isinstance(segments, list):
        segments = {tracks[0].id: segments} if tracks else {}
    chosen = state.subtitle_track or "source"
    if chosen not in {t.id for t in tracks}:
        chosen = "source"
    name = media.get("original_filename") or "Untitled"
    defaults = Captions()
    return Project(
        id=project_id,
        name=name,
        updated_at=state.updated_at or 0.0,
        preset=state.preset,
        sources=[Source(
            media_id=project_id, name=name, linked_tracks=linked,
            caption_track=chosen if chosen in {t.id for t in linked} else "source",
        )],
        outputs=[Output(
            id=project_id,
            name=name,
            clips=[Clip(id="c1", media_id=project_id, in_sec=in_sec, out_sec=out_sec)] if out_sec > in_sec else [],
            canvas=state.canvas or Canvas(),
            captions=Captions(
                enabled=state.use_subs if state.use_subs is not None else True,
                track=chosen if chosen in {t.id for t in laid} else "clips",
                style=state.style or defaults.style,
                position=state.position or defaults.position,
                size=state.size or defaults.size,
            ),
            tracks=laid,
            source_volume=audio.source_volume,
            loop=trim.loop,
            watermark=state.watermark if state.watermark is not None else True,
        )],
        track_segments=segments,
    )


def to_state(project: Project) -> ProjectState | None:
    """The one-file form of a project, None when it no longer has one."""
    if len(project.outputs) != 1 or len(project.sources) != 1:
        return None
    output, source = project.outputs[0], project.sources[0]
    if len(output.clips) != 1 or source.media_id != project.id or output.inserts or output.effects or not output.plain_sound:
        return None
    if output.muted or any(t.muted for t in source.linked_tracks):
        return None
    clip = output.clips[0]
    if clip.frame is not None or clip.moves or clip.volume != 1.0 or clip.takes or clip.line or project.fit_of(clip) or not source.plain_sound(clip.in_sec):
        return None
    media = read_media(source.media_id) or {}
    whole = clip.out_sec >= float(media.get("duration") or 0.0) - 1e-3
    captions = output.captions
    return ProjectState(
        style=captions.style, position=captions.position, size=captions.size, canvas=output.canvas,
        trim_range=Trim(in_sec=clip.in_sec, out_sec=0.0 if whole else clip.out_sec, loop=output.loop),
        audio=AudioMix(source_volume=output.source_volume, extras=[
            ExtraTrackRef(id=t.id, volume=t.volume, name=t.name, duration=t.duration)
            for t in [*source.linked_tracks, *output.tracks]
        ]),
        use_subs=captions.enabled,
        display_mode=captions.style.mode,
        updated_at=project.updated_at,
        extra_segments=project.track_segments,
        subtitle_track=captions.track if captions.track != "clips" else source.caption_track,
        watermark=output.watermark,
        preset=project.preset,
    )
