"""Running exports, so the editor can cancel one.

An export registers an `ExportJob` under its video id. The render paths hand
every ffmpeg process they start to `job.track`, and check `job.raise_if_cancelled`
between frames. `cancel(video_id)` flips the flag and kills the tracked
processes, so a long render stops at once instead of finishing in the
background.
"""
from __future__ import annotations

import logging
import subprocess
import threading

log = logging.getLogger(__name__)


class ExportCancelled(Exception):
    """Raised inside a render when its export was cancelled."""


class ExportJob:
    def __init__(self, video_id: str) -> None:
        self.video_id = video_id
        self._cancelled = threading.Event()
        self._procs: list[subprocess.Popen] = []
        self._lock = threading.Lock()

    @property
    def cancelled(self) -> bool:
        return self._cancelled.is_set()

    def track(self, proc: subprocess.Popen) -> None:
        with self._lock:
            self._procs.append(proc)
        if self.cancelled:
            _kill(proc)

    def raise_if_cancelled(self) -> None:
        if self.cancelled:
            raise ExportCancelled(self.video_id)

    def cancel(self) -> None:
        self._cancelled.set()
        with self._lock:
            procs = list(self._procs)
        for proc in procs:
            _kill(proc)


def _kill(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        try:
            proc.kill()
        except OSError:
            pass


_jobs: dict[str, ExportJob] = {}
_jobs_lock = threading.Lock()


def begin(video_id: str) -> ExportJob:
    job = ExportJob(video_id)
    with _jobs_lock:
        previous = _jobs.get(video_id)
        _jobs[video_id] = job
    if previous is not None:
        # A second export of the same project replaces the first one.
        previous.cancel()
    return job


def end(job: ExportJob) -> None:
    with _jobs_lock:
        if _jobs.get(job.video_id) is job:
            del _jobs[job.video_id]


def cancel(video_id: str) -> bool:
    """Cancel the running export of `video_id`. False when none is running."""
    with _jobs_lock:
        job = _jobs.get(video_id)
    if job is None:
        return False
    log.info("export.cancel video_id=%s", video_id)
    job.cancel()
    return True
