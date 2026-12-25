"""API: choices of the user that every project and every device shares."""
from __future__ import annotations

import json
import logging
import threading
from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel, Field, ValidationError

from . import storage
from .models import Canvas, ExportFormat, GifQuality
from .projects import Captions

log = logging.getLogger("cutstorm")
router = APIRouter()
_lock = threading.Lock()


class ExportChoice(BaseModel):
    format: ExportFormat = "mp4"
    gif_quality: GifQuality = "medium"


class Look(BaseModel):
    """What the first output of a new project looks like."""
    canvas: Canvas
    captions: Captions
    watermark: bool


class PauseChoice(BaseModel):
    threshold_sec: float = Field(default=0.4, ge=0.0, le=10.0)
    padding_sec: float = Field(default=0.08, ge=0.0, le=5.0)


class Settings(BaseModel):
    export: ExportChoice = Field(default_factory=ExportChoice)
    look: Look | None = None
    pauses: PauseChoice = Field(default_factory=PauseChoice)


def _file() -> Path:
    return storage.UPLOADS_DIR.parent / "settings.json"


def _read() -> Settings:
    try:
        return Settings.model_validate(json.loads(_file().read_text()))
    except FileNotFoundError:
        return Settings()
    except (OSError, ValueError, ValidationError) as exc:
        log.warning("settings.unreadable %s", exc)
        return Settings()


@router.get("/api/settings")
def get_settings() -> Settings:
    return _read()


@router.put("/api/settings")
def put_settings(req: Settings) -> Settings:
    """Change the named parts; the others stay."""
    with _lock:
        now = _read().model_copy(update={k: getattr(req, k) for k in req.model_fields_set})
        storage.atomic_write_text(_file(), now.model_dump_json())
    return now
