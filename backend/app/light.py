"""Small copies of videos for phones: quick to load over Wi-Fi, quick to seek."""
from __future__ import annotations

import logging
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import storage
from .ffmpeg_graph import to_sdr
from .transcribe import ProbeInfo, probe, sound_input

log = logging.getLogger("cutstorm")

SHORT_SIDE = 540
SHEET_SECONDS = 60
SHEET_COLUMNS = 10
THUMB_HEIGHT = 96

_builder = ThreadPoolExecutor(max_workers=1, thread_name_prefix="light")
_waiting: set[str] = set()
_lock = threading.Lock()
_sheets = threading.Semaphore(2)
_sheet_locks: dict[Path, threading.Lock] = {}


def light_path(media_id: str) -> Path:
    return storage.UPLOADS_DIR / f"{media_id}_phone.mp4"


def ensure(media_id: str) -> bool:
    """True when the copy is there; otherwise it is made in the background."""
    if light_path(media_id).exists():
        return True
    with _lock:
        if media_id not in _waiting:
            _waiting.add(media_id)
            _builder.submit(_build, media_id)
    return False


def _build(media_id: str) -> None:
    src, dst = storage.find_media_file(media_id), light_path(media_id)
    part = dst.with_name(f".{dst.name}.part")
    try:
        if src is None or dst.exists():
            return
        info = probe(src)
        if info.is_audio_only:
            return
        side = min(SHORT_SIDE, info.width, info.height) // 2 * 2
        size = f"-2:{side}" if info.width >= info.height else f"{side}:-2"
        chain = ["fps=30"] if info.fps is None or info.fps > 30 else []
        chain += [f"scale={size}", *(to_sdr() if info.hdr else [])]
        if info.alpha and _build_clear(src, info, ",".join(chain), part):
            if storage.find_media_file(media_id) is not None:
                part.replace(dst)
            return
        subprocess.run(
            ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", *sound_input(src), "-map", "0:v:0", "-map", "0:a:0?",
             "-vf", ",".join(chain), "-c:v", "libx264", "-preset", "veryfast", "-crf", "25",
             "-force_key_frames", "expr:gte(t,n_forced*0.5)", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-movflags", "+faststart", "-f", "mp4", str(part)],
            check=True, capture_output=True,
        )
        if storage.find_media_file(media_id) is not None:  # not deleted meanwhile
            part.replace(dst)
        log.info("light.ready media_id=%s bytes=%d", media_id, dst.stat().st_size if dst.exists() else 0)
    except Exception as exc:
        log.warning("light.failed media_id=%s: %s", media_id, getattr(exc, "stderr", None) or exc)
    finally:
        part.unlink(missing_ok=True)
        with _lock:
            _waiting.discard(media_id)


def _build_clear(src: Path, info: ProbeInfo, chain: str, out: Path) -> bool:
    """HEVC, the only video with transparency that Safari shows. macOS makes it itself: what ffmpeg
    writes here is refused by Apple's own decoder."""
    tool = shutil.which("avconvert") if sys.platform == "darwin" else None
    if tool is None:
        return False
    with tempfile.TemporaryDirectory(prefix="cutstorm-clear-") as tmp:
        between, made = Path(tmp) / "a.mov", Path(tmp) / "b.mov"
        for cmd in (
            ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", *info.reader, *sound_input(src), "-map", "0:v:0", "-map", "0:a:0?",
             "-vf", f"{chain},format=yuva444p10le", "-c:v", "prores_ks", "-profile:v", "4444", "-c:a", "pcm_s16le", str(between)],
            [tool, "--preset", "PresetHEVCHighestQualityWithAlpha", "--source", str(between), "--output", str(made)],
        ):
            done = subprocess.run(cmd, capture_output=True)
            if done.returncode != 0:
                log.warning("light.clear failed: %s", (done.stderr or done.stdout).decode("utf-8", "replace")[-300:])
                return False
        shutil.copyfile(made, out)
    return True


def sheet(media_id: str, number: int, duration: float) -> Path | None:
    """A picture with one small frame per second for a minute of video, ten in a row."""
    if number < 0 or number * SHEET_SECONDS >= duration:
        return None
    out = storage.OUTPUTS_DIR / f"thumbs_{media_id}_s{number}.jpg"
    with _lock:
        lock = _sheet_locks.setdefault(out, threading.Lock())
    with lock:
        if out.exists():
            return out
        light = light_path(media_id)
        src = light if light.exists() else storage.find_media_file(media_id)
        if src is None:
            return None
        part = out.with_name(f".{out.name}")
        rows = SHEET_SECONDS // SHEET_COLUMNS
        with _sheets:
            done = subprocess.run(
                ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-nostdin", "-ss", str(number * SHEET_SECONDS),
                 "-t", str(SHEET_SECONDS), "-i", str(src),
                 "-vf", f"fps=1:start_time=0:round=up,scale=-2:{THUMB_HEIGHT},tile={SHEET_COLUMNS}x{rows}",
                 "-frames:v", "1", "-q:v", "5", "-f", "mjpeg", str(part)],
                capture_output=True,
            )
        if done.returncode != 0 or not part.exists():
            part.unlink(missing_ok=True)
            raise RuntimeError(done.stderr.decode("utf-8", "replace")[-300:] or "no frames")
        part.replace(out)
        return out


def loudness(path: Path) -> float | None:
    """Loudness of a file in LUFS. None when it has no sound, or only silence."""
    done = subprocess.run(
        ["ffmpeg", "-nostats", "-nostdin", *sound_input(path), "-map", "0:a:0", "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
        capture_output=True, text=True, errors="replace",
    )
    found = re.findall(r"^\s+I:\s+(-?[\d.]+) LUFS", done.stderr, flags=re.M)
    value = float(found[-1]) if found else None
    return value if value is not None and value > -60 else None
