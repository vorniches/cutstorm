"""Background removal of files nobody owns, of old exports, and of transcriptions nobody runs."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time

from . import live, projects, routes_uploads, storage
from .ingest import transcribe_tasks
from .storage import (
    AUDIO_EXTS,
    EXTRA_ID_RE,
    VIDEO_ID_RE,
    edit_meta,
    existing_video_ids,
    referenced_extra_ids,
)

log = logging.getLogger("cutstorm")

# Rendered files are deleted after this many days; 0 keeps them. The project
# itself stays, so an export can be made again.
EXPORT_KEEP_DAYS = float(os.environ.get("EXPORT_KEEP_DAYS") or 7)


def _sweep_stale_meta() -> dict:
    """Mark any pending meta.json as stale when no bg task owns its video_id.
    Called on startup (after a crash pending becomes stale) and periodically
    during runtime (if a worker crashes mid-whisper)."""
    n = 0
    try:
        for f in storage.UPLOADS_DIR.glob("*.json"):
            try:
                data = json.loads(f.read_text())
            except Exception:
                continue
            if data.get("status") != "pending":
                continue
            vid = data.get("video_id")
            entry = transcribe_tasks.get(vid) if vid else None
            if entry is not None and not entry[0].done():
                continue
            edit_meta(f.stem, lambda d: d.update(status="stale"))
            log.info("meta.sweep stale video_id=%s", vid)
            n += 1
    except Exception as exc:  # pragma: no cover
        log.warning("meta.sweep failed: %s", exc)
    return {"stale_marked": n}


def _sweep_old_exports() -> dict:
    """Delete exported videos and GIFs older than EXPORT_KEEP_DAYS."""
    n = 0
    if EXPORT_KEEP_DAYS > 0:
        oldest = time.time() - EXPORT_KEEP_DAYS * 24 * 3600
        for f in [*storage.OUTPUTS_DIR.glob("*.mp4"), *storage.OUTPUTS_DIR.glob("*.gif")]:
            # `<id>.part.gif` is what a killed conversion leaves behind.
            if not VIDEO_ID_RE.match(f.name.split(".")[0]):
                continue
            try:
                if f.stat().st_mtime < oldest:
                    f.unlink()
                    n += 1
            except OSError as exc:
                log.warning("exports.sweep skip %s: %s", f.name, exc)
    return {"old_exports": n}


def sweep_orphans() -> dict:
    """Remove artifacts on disk whose owning meta no longer exists.

    Cleans thumbnails sprite sheets, output mp4s, ass subtitle files, URL
    cache entries that point at missing videos, and extra-audio files not
    referenced by any project. Also deletes old exports and runs the
    pending→stale pass."""
    counts = {"thumbs": 0, "outputs": 0, "ass": 0, "url_cache": 0, "extras": 0, "media": 0}
    try:
        owned = existing_video_ids()
        used_media, _tracks, project_outputs = projects.references()
        owned_meta = {p.stem for p in storage.UPLOADS_DIR.glob("*.json") if VIDEO_ID_RE.match(p.stem)}

        # outputs/ — thumbnails, mp4, ass with dead owners
        for sprite in storage.OUTPUTS_DIR.glob("thumbs_*.jpg"):
            # filename: thumbs_{video_id}_{count}_{width}.jpg
            parts = sprite.stem.split("_")
            if len(parts) >= 2 and not VIDEO_ID_RE.match(parts[1]):
                continue
            if len(parts) >= 2 and parts[1] not in owned_meta:
                sprite.unlink()
                counts["thumbs"] += 1
        owned_outputs = owned_meta | project_outputs
        for mp4 in storage.OUTPUTS_DIR.glob("*.mp4"):
            if VIDEO_ID_RE.match(mp4.stem) and mp4.stem not in owned_outputs:
                mp4.unlink()
                counts["outputs"] += 1
        for ass in storage.OUTPUTS_DIR.glob("*.ass"):
            if VIDEO_ID_RE.match(ass.stem) and ass.stem not in owned_meta:
                ass.unlink()
                counts["ass"] += 1
        for gif in storage.OUTPUTS_DIR.glob("*.gif"):
            if VIDEO_ID_RE.match(gif.stem) and gif.stem not in owned_outputs:
                gif.unlink()
                counts["outputs"] += 1

        # uploads/url_cache/*.json
        cache_dir = storage.UPLOADS_DIR / "url_cache"
        if cache_dir.exists():
            for entry in cache_dir.glob("*.json"):
                try:
                    d = json.loads(entry.read_text())
                except Exception:
                    entry.unlink(missing_ok=True)
                    counts["url_cache"] += 1
                    continue
                vid = d.get("video_id")
                if not vid or vid not in owned:
                    entry.unlink(missing_ok=True)
                    counts["url_cache"] += 1

        # uploads/extra_*.{audio-ext} — drop unreferenced.
        # IMPORTANT: skip files newer than EXTRA_GRACE_SEC. The frontend's
        # autosave debounces project-state PUTs by ~500ms, and a server
        # restart inside that window would otherwise wipe the extra track
        # the user just uploaded (race observed during loop-mode rollout).
        # 24h is plenty of headroom and still cleans up genuinely abandoned
        # files on the next periodic sweep.
        EXTRA_GRACE_SEC = 24 * 3600
        for f in storage.OUTPUTS_DIR.glob("sound_*.json"):
            sound_id = f.stem.removeprefix("sound_")
            if sound_id not in owned_meta and storage.find_extra_audio(sound_id) is None:
                f.unlink(missing_ok=True)
        now = time.time()
        referenced = referenced_extra_ids()
        for ext in AUDIO_EXTS:
            for p in storage.UPLOADS_DIR.glob(f"extra_*.{ext}"):
                stem = p.stem  # extra_{id}
                if not stem.startswith("extra_"):
                    continue
                eid = stem[len("extra_"):]
                if not EXTRA_ID_RE.match(eid):
                    continue
                if eid in referenced:
                    continue
                try:
                    age = now - p.stat().st_mtime
                except OSError:
                    continue
                if age < EXTRA_GRACE_SEC:
                    log.info(
                        "orphan_sweep.skip_recent_extra id=%s age=%.0fs",
                        eid, age,
                    )
                    continue
                p.unlink()
                counts["extras"] += 1

        routes_uploads.sweep()

        # Media taken in for a project of clips and used by none. The same grace
        # applies: the project may not be saved yet.
        for f in storage.UPLOADS_DIR.glob("*.json"):
            if not VIDEO_ID_RE.match(f.stem) or f.stem in used_media or f.stem in transcribe_tasks:
                continue
            if now - f.stat().st_mtime < EXTRA_GRACE_SEC or not projects.is_media_only(f.stem):
                continue
            projects.delete_media(f.stem)
            counts["media"] += 1
        counts["pages"] = live.sweep_pages(EXTRA_GRACE_SEC)
    except Exception as exc:  # pragma: no cover
        log.warning("orphan_sweep failed: %s", exc)

    summary = {**counts, **_sweep_old_exports(), **_sweep_stale_meta()}
    log.info("orphan_sweep %s", summary)
    return summary


async def sweep_loop() -> None:
    """Periodic background task. Runs sweep_orphans every hour plus a
    faster pending-stale pass every 60s."""
    while True:
        try:
            await asyncio.sleep(60)
            _sweep_stale_meta()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover
            log.warning("sweep_loop.stale iteration failed: %s", exc)


async def orphan_loop() -> None:
    while True:
        try:
            await asyncio.sleep(3600)
            sweep_orphans()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover
            log.warning("sweep_loop.orphans iteration failed: %s", exc)
