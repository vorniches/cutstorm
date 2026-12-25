"""Media made here instead of uploaded: an HTML page drawn frame by frame into a
video, and a silent stand-in for a recording that does not exist yet.

The page sets `window.clip` with `open(values)` and `draw(t)`; the README has the
contract. It comes from outside, so it runs cut off from the network, from this
server and from any storage, the way a sandboxed iframe would.

A page is drawn small at first, for the editor. An export draws it in full size,
into a second file next to the draft; the draft itself never changes. The page is
kept, so its settings can be changed later: that makes another media file.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import Future
from fractions import Fraction
from pathlib import Path
from typing import Any, Callable

from playwright.async_api import Error as PlaywrightError, Page, Route, async_playwright
from pydantic import BaseModel, Field, ValidationError, model_validator

from . import export_jobs, light, storage
from .export_jobs import ExportJob
from .ingest import write_media_meta
from .models import Segment, Word
from .sentence_chunks import chunks_by_sentence
from .transcribe import probe
from .video_codec import clear_args, h264_args

log = logging.getLogger("cutstorm")

WIDTH, HEIGHT = 1920, 1080  # what a page counts as, whatever the size of the draft
DRAFT = 1280, 720
LONGEST_SEC = 3600
START_TIMEOUT_SEC = 60  # for the page to load, and again for `open`
DRAW_TIMEOUT_SEC = 30

_URL = "http://live.invalid/"
_POLICY = "sandbox allow-scripts; default-src data: blob: 'unsafe-inline' 'unsafe-eval'"
_PREPARE = """
addEventListener("securitypolicyviolation", (e) => {
  throw new Error(`The page asked for ${e.blockedURI}. It has no network: put everything into the file.`);
});
// A canvas may be read a moment after it was drawn; WebGL would have cleared it.
const getContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (kind, options) {
  return getContext.call(this, kind, /webgl/.test(kind) ? { ...options, preserveDrawingBuffer: true } : options);
};
"""
_OPEN = """async (given) => {
  const { settings = [], alpha = false } = window.clip;
  const values = Object.fromEntries(settings.map((s) => [s.id, s.value]));
  const { duration, fps, words } = await window.clip.open({ ...values, ...given });
  return { duration, fps: fps ?? 30, words: words ?? [], settings, alpha: !!alpha };
}"""
# The picture of a canvas, or null when the page has to be photographed.
_DRAW = """async (t) => {
  await window.clip.draw(t);
  return window.clip.canvas ? (window.clip.alpha ? window.clip.canvas.toDataURL("image/png") : window.clip.canvas.toDataURL("image/jpeg", 0.97)).split(",")[1] : null;
}"""


# Lets the editor ask a page in an iframe for single frames: {n, values, t} is
# answered with {n}, or {n, error}. `open` is called again only for other values.
_BRIDGE = """<script>(() => {
  let opened = null, frames = 1, fps = 30, broken = null;
  addEventListener("error", (e) => (broken ??= e.message));
  addEventListener("unhandledrejection", (e) => (broken ??= String(e.reason?.message ?? e.reason)));
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  addEventListener("message", async (e) => {
    if (e.source !== parent || typeof e.data?.n !== "number") return;
    const { n, values, t } = e.data;
    const answer = { n };
    try {
      while (typeof window.clip?.open !== "function" || typeof window.clip.draw !== "function") {
        if (broken) throw new Error(broken);
        await pause(30);
      }
      const asked = JSON.stringify(values);
      if (asked !== opened) {
        opened = null;
        const own = Object.fromEntries((window.clip.settings ?? []).map((s) => [s.id, s.value]));
        const got = await window.clip.open({ ...own, ...values });
        fps = got.fps ?? 30;
        frames = Math.max(1, Math.round(got.duration * fps));
        opened = asked;
      }
      await window.clip.draw(Math.min(Math.floor(t * fps + 0.01), frames - 1) / fps);
      await Promise.race([new Promise(requestAnimationFrame), pause(100)]);
    } catch (err) {
      answer.error = String(err?.message ?? err);
    }
    parent.postMessage(answer, "*");
  });
})();</script>"""


class Timing(BaseModel):
    """How long a made file is, and which words are said when."""

    duration: float = Field(gt=0, le=LONGEST_SEC)
    words: list[Word] = Field(default_factory=list)

    @model_validator(mode="after")
    def _words_in_order(self) -> "Timing":
        before = 0.0
        for w in self.words:
            if not (before <= w.start <= w.end and w.start < self.duration):
                raise ValueError(f"the word {w.text!r} at {w.start} is out of order or past the end")
            w.end = min(w.end, self.duration)
            before = w.start
        return self

    def segments(self) -> list[Segment]:
        sentences = chunks_by_sentence(self.words, len(self.words))
        return [
            Segment(start=s[0].start, end=s[-1].end, text=" ".join(w.text.strip() for w in s), words=s)
            for s in sentences
        ]


class Opened(Timing):
    fps: int = Field(ge=1, le=60)
    # What the page does not draw can be seen through.
    alpha: bool = False
    # As the page gives them; only the editor reads them.
    settings: list[dict] = Field(default_factory=list)


# Pages being drawn, and the ones that failed since the server started. A finished
# one is a media file like any other.
_drawing: dict[str, dict] = {}
_lock = threading.Lock()


def state(media_id: str) -> dict | None:
    with _lock:
        return _drawing.get(media_id)


def _report(job: ExportJob, **change) -> None:
    with _lock:
        _drawing[job.video_id] = {**_drawing[job.video_id], **change}


def _id(*made_of: Any) -> str:
    return hashlib.sha256(json.dumps(made_of, sort_keys=True).encode()).hexdigest()[:16]


def _is_here(media_id: str, name: str) -> bool:
    """The file was made before: it stays as it is, and takes the new name."""
    return storage.find_media_file(media_id) is not None and storage.update_meta(media_id, {"original_filename": name})


def _keep(part: Path, media_id: str, name: str, timing: Timing, **more: Any) -> None:
    file = storage.video_path(media_id, part.suffix[1:])
    part.replace(file)
    write_media_meta(media_id, probe(file), name, timing.segments())
    storage.update_meta(media_id, more)
    light.ensure(media_id)


# ---------- pages ----------


def _page_path(code: str) -> Path:
    return storage.UPLOADS_DIR / f"live_{code}.html"


def _store_page(page: str) -> str:
    code = hashlib.sha256(page.encode()).hexdigest()[:16]
    storage.atomic_write_text(_page_path(code), page)
    return code


def read_page(code: str) -> str | None:
    try:
        return _page_path(code).read_text() if storage.VIDEO_ID_RE.match(code) else None
    except FileNotFoundError:
        return None


def page_for_editor(code: str) -> tuple[str, dict[str, str]] | None:
    """The page as an iframe of the editor gets it, with its headers."""
    page = read_page(code)
    if page is None:
        return None
    # After the doctype: in front of it the browser would fall back to its rules for ancient pages.
    doctype = re.match(r"\s*(<!--.*?-->\s*)*<!doctype[^>]*>", page, re.I | re.S)
    at = doctype.end() if doctype else 0
    return page[:at] + _BRIDGE + page[at:], {"Content-Security-Policy": _POLICY, "Cache-Control": "private, max-age=86400"}


def sweep_pages(older_than_sec: float) -> int:
    """Delete the pages no media file was made from."""
    used = set()
    for f in storage.UPLOADS_DIR.glob("*.json"):
        try:
            used.add((json.loads(f.read_text()).get("live") or {}).get("page"))
        except (OSError, ValueError):
            continue
    with _lock:
        used |= {d["live"]["page"] for d in _drawing.values()}
    gone = 0
    for f in storage.UPLOADS_DIR.glob("live_*.html"):
        if f.stem[len("live_"):] not in used and time.time() - f.stat().st_mtime > older_than_sec:
            f.unlink(missing_ok=True)
            gone += 1
    return gone


# ---------- drawing ----------


def _part(ext: str) -> Path:
    fd, name = tempfile.mkstemp(prefix=".incoming-live-", suffix=f".{ext}", dir=storage.UPLOADS_DIR)
    os.close(fd)
    return Path(name)


def _drawn(part: Path, opened: Opened) -> Path:
    """The file a page is written to. Only a webm keeps its transparency."""
    return part.with_suffix(".webm") if opened.alpha else part


def make_silence(timing: Timing, name: str) -> str:
    """A silent recording with a transcript. Returns its media id."""
    media_id = _id("silence", timing.model_dump())
    if _is_here(media_id, name):
        return media_id
    part = _part("m4a")
    try:
        subprocess.run(
            ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
             "-t", f"{timing.duration:.6f}", "-c:a", "aac", "-movflags", "+faststart", str(part)],
            check=True, capture_output=True,
        )
        _keep(part, media_id, name, timing)
    finally:
        part.unlink(missing_ok=True)
    return media_id


def recipe(media_id: str) -> dict | None:
    """What a media file was drawn from: `page`, `values` and the `settings` of the page."""
    try:
        return json.loads(storage.meta_path(media_id).read_text()).get("live")
    except (OSError, ValueError):
        return None


def start(page: str, values: dict, name: str) -> str:
    """Queue a draft of the page behind the running exports. Returns the media id it will have."""
    media_id = _id("page", page, values)
    made_from = {"page": _store_page(page), "values": values}
    with _lock:
        if _drawing.get(media_id, {}).get("status") == "pending" or (recipe(media_id) and _is_here(media_id, name)):
            return media_id
        _drawing[media_id] = {
            "id": media_id, "name": name, "is_audio_only": False, "light": False, "fps": None, "has_audio": False,
            "duration": None, "width": WIDTH, "height": HEIGHT, "language": None,
            "status": "pending", "percent": 0, "error": None, "segments": [], "live": {**made_from, "settings": []},
        }
    job = export_jobs.begin(media_id)

    def dropped(drawing: Future) -> None:
        if drawing.cancelled():  # while it was still waiting, so `_run` never got to say it
            _report(job, status="cancelled")
            export_jobs.end(job)

    job.submit(lambda: _run(page, made_from, name, job)).add_done_callback(dropped)
    return media_id


def change(media_id: str, values: dict) -> str | None:
    """Draw the page of a media file again with some values changed. None when it was not made from a page."""
    made_from = recipe(media_id)
    page = read_page(made_from["page"]) if made_from else None
    if made_from is None or page is None:
        return None
    # Undo may bring the old file back, so its day of grace starts now.
    storage.meta_path(media_id).touch()
    name = (json.loads(storage.meta_path(media_id).read_text())).get("original_filename") or "Page"
    return start(page, {**made_from["values"], **values}, name)


def unfinished(media_id: str) -> bool:
    """Only the draft of this page is there."""
    return recipe(media_id) is not None and storage.find_final(media_id) is None


def finish(media_id: str, job: ExportJob, on_percent: Callable[[int], None]) -> None:
    """Draw a page in full size, as part of the export that needs it."""
    made_from = recipe(media_id) or {}
    page = read_page(made_from.get("page", ""))
    if page is None:
        raise RuntimeError("The page of a live clip is no longer on the server. Send it again.")
    part = _part("mp4")
    try:
        opened = asyncio.run(_draw(page, made_from["values"], part, job, (WIDTH, HEIGHT), lambda **now: on_percent(now.get("percent", 0))))
        drawn = _drawn(part, opened)
        drawn.replace(storage.final_path(media_id, drawn.suffix[1:]))
    except Exception as exc:
        if job.cancelled:
            raise
        raise RuntimeError(f"A live clip could not be drawn: {_reason(exc)}") from exc
    finally:
        for f in (part, part.with_suffix(".webm")):
            f.unlink(missing_ok=True)


def _run(page: str, made_from: dict, name: str, job: ExportJob) -> None:
    part = _part("mp4")
    try:
        opened = asyncio.run(_draw(page, made_from["values"], part, job, DRAFT, lambda **now: _report(job, **now)))
        said = _id("words", [w.model_dump() for w in opened.words])
        _keep(_drawn(part, opened), job.video_id, name, opened, width=WIDTH, height=HEIGHT, live={**made_from, "settings": opened.settings, "words": said})
        with _lock:
            del _drawing[job.video_id]
    except Exception as exc:
        if job.cancelled:
            _report(job, status="cancelled")
        else:
            log.warning("live.failed id=%s err=%s", job.video_id, exc)
            _report(job, status="error", error=_reason(exc)[:600])
    finally:
        for f in (part, part.with_suffix(".webm")):
            f.unlink(missing_ok=True)
        export_jobs.end(job)


def _reason(exc: Exception) -> str:
    if isinstance(exc, ValidationError):
        found = exc.errors()[0]
        where = ".".join(map(str, found["loc"]))
        return f"open() returned something unusable: {where + ': ' if where else ''}{found['msg']}"
    # Playwright puts the name of its call in front of what the page said, and its own calls after it.
    said = str(exc).removeprefix("Page.evaluate: ").split("\n    at eval ")[0]
    return said or type(exc).__name__


async def _within(seconds: float, what: str, call) -> Any:
    try:
        return await asyncio.wait_for(call, seconds)
    except asyncio.TimeoutError:
        raise RuntimeError(f"{what} took longer than {seconds} s")


async def _serve(route: Route, html: str) -> None:
    if route.request.url == _URL:
        await route.fulfill(body=html, content_type="text/html; charset=utf-8", headers={"Content-Security-Policy": _POLICY})
    else:
        await route.abort()


async def _draw(
    html: str, values: dict, out: Path, job: ExportJob, size: tuple[int, int], report: Callable[..., None],
) -> Opened:
    job.raise_if_cancelled()
    # On a Mac the graphics card draws; the software renderer is many times slower.
    # In Docker Chromium runs as root, where it has no sandbox of its own.
    args = ["--use-angle=metal"] if sys.platform == "darwin" else ["--no-sandbox"]
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=args)
        try:
            page = await browser.new_page(viewport={"width": size[0], "height": size[1]}, device_scale_factor=1)
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            await page.route("**/*", lambda route: _serve(route, html))
            await page.add_init_script(_PREPARE)
            await _within(START_TIMEOUT_SEC, "loading the page", page.goto(_URL, timeout=0))
            await _ready(page, errors)
            try:
                opened = Opened.model_validate(await _within(START_TIMEOUT_SEC, "open()", page.evaluate(_OPEN, values)))
                frames = max(1, round(opened.duration * opened.fps))
                opened.duration = frames / opened.fps
                report(duration=opened.duration, fps=[opened.fps, 1], segments=[s.model_dump() for s in opened.segments()])
                await _encode(page, opened, frames, errors, _drawn(out, opened), job, size, lambda pct: report(percent=pct))
            except PlaywrightError as exc:
                # "Failed to fetch" says less than the refusal reported a moment later.
                await asyncio.sleep(0.1)
                if errors:
                    raise RuntimeError(errors[0]) from exc
                raise
            return opened
        finally:
            await browser.close()


async def _ready(page: Page, errors: list[str]) -> None:
    for _ in range(START_TIMEOUT_SEC * 20):
        if errors:
            raise RuntimeError(errors[0])
        if await page.evaluate("() => typeof window.clip?.open === 'function' && typeof window.clip.draw === 'function'"):
            return
        await asyncio.sleep(0.05)
    raise RuntimeError("The page never set window.clip with open() and draw().")


async def _photograph(page: Page, alpha: bool) -> bytes:
    for _ in range(2):
        try:
            return await page.screenshot(type="png", animations="disabled", omit_background=alpha)
        except PlaywrightError as exc:
            # Happens now and then to the first frame drawn by the graphics card.
            if "Unable to capture screenshot" not in str(exc):
                raise
    return await page.screenshot(type="png", animations="disabled", omit_background=alpha)


async def _encode(
    page: Page, opened: Opened, frames: int, errors: list[str], out: Path, job: ExportJob, size: tuple[int, int], on_percent: Callable[[int], None],
) -> None:
    fps, alpha = opened.fps, opened.alpha
    codec = clear_args(18 if size == DRAFT else 10) if alpha else h264_args(*size, Fraction(fps))
    # Marked as sRGB, which it is: browsers show video marked as BT.709 lighter than the page was.
    cmd = ["ffmpeg", "-y", "-nostats", "-loglevel", "error", "-f", "image2pipe", "-framerate", str(fps), "-i", "pipe:0",
           "-vf", f"scale={size[0]}:{size[1]}:out_color_matrix=bt709:out_range=tv,setsar=1,format={'yuva420p' if alpha else 'yuv420p'},setparams=color_primaries=bt709:color_trc=iec61966-2-1",
           *codec, "-g", str(fps),  # a key frame a second, to seek quickly
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "iec61966-2-1", "-color_range", "tv",
           *([] if alpha else ["-movflags", "+faststart"]), str(out)]
    with tempfile.TemporaryFile() as err:
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err)
        job.track(proc)
        assert proc.stdin is not None
        try:
            for i in range(frames):
                job.raise_if_cancelled()
                drawn = await _within(DRAW_TIMEOUT_SEC, f"draw({i / fps:.3f})", page.evaluate(_DRAW, i / fps))
                shot = base64.b64decode(drawn) if drawn else await _photograph(page, alpha)
                if errors:
                    raise RuntimeError(errors[0])
                proc.stdin.write(shot)
                on_percent(i * 100 // frames)
            proc.stdin.close()
            proc.wait()
        except BrokenPipeError:
            proc.wait()
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
        job.raise_if_cancelled()
        if proc.returncode != 0:
            err.seek(0)
            raise RuntimeError(f"ffmpeg failed: {err.read().decode('utf-8', 'replace')[-500:]}")
