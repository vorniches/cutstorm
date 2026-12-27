"""The Cut/Storm server: startup, background tasks and the pieces of the API put together."""
from __future__ import annotations

import asyncio
import logging
import os
import time
from contextlib import asynccontextmanager

# Before the app's own modules, which log while they load.
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    force=True,
)
log = logging.getLogger("cutstorm")

from fastapi import FastAPI, WebSocket
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from . import export_jobs, phones, routes_clips, routes_export, routes_media, routes_phones, routes_projects, routes_transcribe, routes_uploads, settings, tools, url_import, ws
from .cleanup import orphan_loop, sweep_loop, sweep_orphans
from .ingest import transcribe_tasks
from .routes_media import FONTS_DIR
from .security import SameSiteOnly
from .storage import STATIC_DIR
from .transcribe import _get_fw_model


async def _warmup_whisper() -> None:
    """Preload the default whisper model on startup so the first real upload
    doesn't pay the cold-load cost (~2 min for large-v3 from a mounted volume
    on macOS Docker). Runs in a worker thread so uvicorn remains responsive
    during warmup — /health and UI come up immediately, transcription just
    waits on the already-holding model lock if it arrives mid-warmup."""
    model_name = os.environ.get("WHISPER_MODEL", "large-v3")
    log.info("warmup.whisper start model=%s", model_name)
    t0 = time.perf_counter()
    try:
        await asyncio.to_thread(_get_fw_model, model_name)
    except Exception as exc:
        log.warning("warmup.whisper failed: %s", exc)
        return
    log.info("warmup.whisper done elapsed=%.1fs", time.perf_counter() - t0)


@asynccontextmanager
async def lifespan(app: FastAPI):
    ws.set_loop(asyncio.get_running_loop())
    sweep_orphans()
    stale_task = asyncio.create_task(sweep_loop())
    orphan_task = asyncio.create_task(orphan_loop())
    warmup_task = asyncio.create_task(_warmup_whisper())
    awake_task = asyncio.create_task(phones.stay_awake(lambda: export_jobs.busy() or bool(transcribe_tasks)))
    if phones.phones.listed():
        await phones.listener.start(app)
    try:
        yield
    finally:
        await phones.listener.stop()
        awake_task.cancel()
        stale_task.cancel()
        orphan_task.cancel()
        warmup_task.cancel()


app = FastAPI(title="CutStorm", lifespan=lifespan)
app.add_middleware(phones.PhoneGate)
app.add_middleware(SameSiteOnly)
for module in (routes_transcribe, url_import, routes_projects, routes_media, routes_export, routes_clips, routes_phones, routes_uploads, settings):
    app.include_router(module.router)


@app.get("/health")
def health() -> JSONResponse:
    """`tools` has the versions of what Cut/Storm works with. None means it is missing: without yt_dlp nothing
    can be imported by its link."""
    return JSONResponse({"status": "ok", "tools": tools.found()})


@app.websocket("/ws/progress/{job_id}")
async def ws_progress(websocket: WebSocket, job_id: str) -> None:
    await ws.handle(websocket, job_id)


if FONTS_DIR.exists():
    app.mount("/fonts", StaticFiles(directory=str(FONTS_DIR)), name="fonts")

if STATIC_DIR.exists() and (STATIC_DIR / "index.html").exists():
    app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")
