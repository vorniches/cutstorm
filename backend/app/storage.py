"""Files on disk: where a project keeps its media, its meta.json and its exports."""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from pathlib import Path
from typing import Callable

from fastapi import HTTPException

UPLOADS_DIR = Path(os.environ.get("UPLOADS_DIR", "/data/uploads"))
OUTPUTS_DIR = Path(os.environ.get("OUTPUTS_DIR", "/data/outputs"))
MODELS_DIR = Path(os.environ.get("MODELS_DIR", "/data/models"))
STATIC_DIR = Path(os.environ.get("STATIC_DIR", "/app/static"))
MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_BYTES", str(2 * 1024**3)))


for d in (UPLOADS_DIR, OUTPUTS_DIR, MODELS_DIR):
    d.mkdir(parents=True, exist_ok=True)


def existing_video_ids() -> set[str]:
    """Set of video_ids that have at least one media file on disk right now."""
    ids: set[str] = set()
    try:
        for ext in _ALLOWED_EXTS + PICTURE_EXTS:
            for p in UPLOADS_DIR.glob(f"*.{ext}"):
                stem = p.stem
                if VIDEO_ID_RE.match(stem):
                    ids.add(stem)
    except Exception:  # pragma: no cover
        pass
    return ids


VIDEO_ID_RE = re.compile(r"^[a-f0-9]{16}$")


def validate_video_id(video_id: str) -> None:
    if not VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=404, detail="video not found")


def hash_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def meta_path(video_id: str) -> Path:
    return UPLOADS_DIR / f"{video_id}.json"


VIDEO_EXTS = ("mp4", "mov", "mkv", "webm", "avi", "gif")
AUDIO_EXTS = ("mp3", "wav", "m4a", "ogg", "flac", "aac", "webm")
_ALLOWED_EXTS = VIDEO_EXTS + AUDIO_EXTS
# Only shown over clips. They are stored as one of these, whatever came in.
PICTURE_EXTS = ("png", "jpg")
MIME_BY_EXT = {
    "mp4":  "video/mp4",
    "mov":  "video/quicktime",
    "mkv":  "video/x-matroska",
    "webm": "video/webm",
    "avi":  "video/x-msvideo",
    "gif":  "image/gif",
    "mp3":  "audio/mpeg",
    "wav":  "audio/wav",
    "m4a":  "audio/mp4",
    "ogg":  "audio/ogg",
    "flac": "audio/flac",
    "aac":  "audio/aac",
    "png":  "image/png",
    "jpg":  "image/jpeg",
}


def ext_from_filename(name: str | None) -> str:
    if not name:
        return "mp4"
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in _ALLOWED_EXTS:
        raise HTTPException(status_code=415, detail=f"unsupported file type: .{ext}")
    return ext


def video_path(video_id: str, ext: str = "mp4") -> Path:
    return UPLOADS_DIR / f"{video_id}.{ext}"


def find_media_file(video_id: str) -> Path | None:
    for ext in _ALLOWED_EXTS + PICTURE_EXTS:
        p = UPLOADS_DIR / f"{video_id}.{ext}"
        if p.exists():
            return p
    return None


def final_path(media_id: str, ext: str = "mp4") -> Path:
    """A live page in full size. The file the editor plays is its draft."""
    return UPLOADS_DIR / f"{media_id}_final.{ext}"


def _made(path: Callable[[str, str], Path], media_id: str) -> Path | None:
    # A file with transparency is a webm.
    return next((p for p in (path(media_id, "mp4"), path(media_id, "webm")) if p.exists()), None)


def find_final(media_id: str) -> Path | None:
    return _made(final_path, media_id)


def find_export_file(media_id: str) -> Path | None:
    return find_final(media_id) or find_media_file(media_id)


def preview_path(video_id: str, ext: str = "mp4") -> Path:
    return UPLOADS_DIR / f"{video_id}_preview.{ext}"


def find_preview(video_id: str) -> Path | None:
    return _made(preview_path, video_id)


EXTRA_ID_RE = re.compile(r"^[a-f0-9]{16}$")


def find_extra_audio(extra_id: str) -> Path | None:
    if not EXTRA_ID_RE.match(extra_id):
        return None
    for ext in AUDIO_EXTS:
        p = UPLOADS_DIR / f"extra_{extra_id}.{ext}"
        if p.exists():
            return p
    return None


def output_path(video_id: str) -> Path:
    return OUTPUTS_DIR / f"{video_id}.mp4"


def gif_output_path(video_id: str) -> Path:
    return OUTPUTS_DIR / f"{video_id}.gif"


def ass_path(video_id: str) -> Path:
    return OUTPUTS_DIR / f"{video_id}.ass"


def atomic_write_text(path: Path, text: str) -> None:
    """Write the file atomically: write to a sibling tmp, then rename. POSIX
    rename within the same directory is atomic, so concurrent readers always
    see either the old or the new file — never the half-written-then-half-
    overwritten frankenstein that produced the JSONDecodeError "Extra data"
    bug observed when autosave races with the upload finaliser."""
    tmp = path.with_suffix(path.suffix + f".tmp-{os.getpid()}-{threading.get_ident()}")
    try:
        tmp.write_text(text)
        os.replace(tmp, path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


# Held around every read-change-write of a meta.json: the editor's autosave and
# a running transcription write to the same file from different threads.
meta_lock = threading.RLock()


def edit_meta(video_id: str, change: Callable[[dict], None]) -> bool:
    """Read meta.json, let `change` modify it, write it back. False when there is
    no such project: a transcription that outlives a deleted project must not
    bring its file back."""
    path = meta_path(video_id)
    with meta_lock:
        if not path.exists():
            return False
        data = json.loads(path.read_text())
        change(data)
        atomic_write_text(path, json.dumps(data))
    return True


def update_meta(video_id: str, patch: dict) -> bool:
    """Merge `patch` into meta.json, keeping everything else in it."""
    return edit_meta(video_id, lambda data: data.update(patch))


def referenced_extra_ids() -> set[str]:
    """Scan all project meta files for extra_audio_id references. Used by
    delete + orphan-sweep to avoid removing an extra audio file that another
    project still points at. Reads BOTH the legacy single-track form
    (`audio.extra_audio_id`) and the multi-track form (`audio.extras: list`)."""
    ids: set[str] = set()
    try:
        for f in UPLOADS_DIR.glob("*.json"):
            try:
                data = json.loads(f.read_text())
            except Exception:
                continue
            audio = (data.get("project") or {}).get("audio") or {}
            # Legacy single-track form
            legacy = audio.get("extra_audio_id")
            if legacy:
                ids.add(legacy)
            # Multi-track form
            for entry in audio.get("extras") or []:
                if isinstance(entry, dict):
                    eid = entry.get("id")
                    if eid:
                        ids.add(eid)
                elif isinstance(entry, str):
                    ids.add(entry)
    except Exception:  # pragma: no cover
        pass
    from . import projects  # it is built on this module
    return ids | projects.references()[1]


def dir_size_bytes(path: Path) -> int:
    total = 0
    try:
        for p in path.rglob("*"):
            if p.is_file():
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    except Exception:  # pragma: no cover
        pass
    return total
