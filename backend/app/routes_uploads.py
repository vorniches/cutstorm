"""API: uploads in parts, which go on after a lost connection."""
from __future__ import annotations

import asyncio
import json
import os
import secrets
import shutil
import time
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from . import storage
from .ingest import add_media, transcribe_media
from .storage import atomic_write_text, ext_from_filename, validate_video_id

router = APIRouter()

KEEP_SEC = 24 * 3600
# What must stay free on the disk besides the file itself.
SPARE_BYTES = 2 * 1024**3

_locks: dict[str, asyncio.Lock] = {}


class NewUpload(BaseModel):
    name: str = Field(min_length=1, max_length=300)
    size: int = Field(gt=0)
    # Recognise speech as soon as the file is here.
    transcribe: bool = False
    language: str | None = None
    model: str | None = None


def _parts_dir() -> Path:
    """A folder of its own: every .json next to the media is taken for a project."""
    return storage.UPLOADS_DIR / "parts"


def _files(upload_id: str) -> tuple[Path, Path]:
    validate_video_id(upload_id)
    base = _parts_dir() / upload_id
    return base, base.with_suffix(".json")


def _read(upload_id: str) -> tuple[Path, Path, dict]:
    part, note = _files(upload_id)
    try:
        return part, note, json.loads(note.read_text())
    except (OSError, ValueError):
        raise HTTPException(status_code=404, detail="no such upload")


def _state(part: Path, about: dict) -> dict:
    received = about["size"] if about.get("media_id") else (part.stat().st_size if part.exists() else 0)
    return {"id": about["id"], "received": received, "size": about["size"], "media_id": about.get("media_id"), "error": about.get("error")}


def sweep() -> None:
    """Forget uploads nobody finished."""
    for note in _parts_dir().glob("*.json"):
        part = note.with_suffix("")
        newest = max(f.stat().st_mtime for f in (note, part) if f.exists())
        if time.time() - newest > KEEP_SEC:
            note.unlink(missing_ok=True)
            part.unlink(missing_ok=True)


@router.post("/api/uploads")
def start(req: NewUpload) -> dict:
    ext_from_filename(req.name)
    limit = os.environ.get("MAX_UPLOAD_BYTES")
    if limit and req.size > int(limit):
        raise HTTPException(status_code=413, detail=f"file exceeds {limit} bytes")
    _parts_dir().mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(storage.UPLOADS_DIR).free < req.size + SPARE_BYTES:
        raise HTTPException(status_code=507, detail="There is not enough free space on the computer for this file.")
    sweep()
    upload_id = secrets.token_hex(8)
    part, note = _files(upload_id)
    part.touch()
    about = {**req.model_dump(), "id": upload_id}
    atomic_write_text(note, json.dumps(about))
    return _state(part, about)


@router.get("/api/uploads/{upload_id}")
def state(upload_id: str) -> dict:
    part, _note, about = _read(upload_id)
    return _state(part, about)


@router.put("/api/uploads/{upload_id}")
async def send_part(upload_id: str, offset: int, request: Request) -> dict:
    """The bytes from `offset` on. 409 with the state when they don't follow what is here."""
    async with _locks.setdefault(upload_id, asyncio.Lock()):
        part, note, about = _read(upload_id)
        now = _state(part, about)
        if about.get("media_id"):
            return now
        if offset != now["received"]:
            raise HTTPException(status_code=409, detail=now)
        with part.open("ab") as f:
            received = offset
            waiting = bytearray()
            # What arrived before the connection broke is kept.
            try:
                async for chunk in request.stream():
                    received += len(chunk)
                    if received > about["size"]:
                        raise HTTPException(status_code=422, detail="more bytes than the file has")
                    waiting += chunk
                    if len(waiting) >= 1 << 20:
                        await asyncio.to_thread(f.write, bytes(waiting))
                        waiting.clear()
            finally:
                f.write(waiting)
        if received == about["size"]:
            try:
                about["media_id"] = await add_media(part, ext_from_filename(about["name"]), about["name"])
            except HTTPException as exc:
                part.unlink(missing_ok=True)
                note.unlink(missing_ok=True)
                raise exc
            atomic_write_text(note, json.dumps(about))
            meta = json.loads(storage.meta_path(about["media_id"]).read_text())
            if about["transcribe"] and not meta.get("segments") and meta.get("status") != "pending":
                transcribe_media(about["media_id"], about["language"], about["model"])
        return _state(part, about)


@router.delete("/api/uploads/{upload_id}")
def drop(upload_id: str) -> dict:
    part, note = _files(upload_id)
    part.unlink(missing_ok=True)
    note.unlink(missing_ok=True)
    return {"ok": True}
