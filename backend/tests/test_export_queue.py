"""Exports render one at a time, in order; one that is still waiting can be cancelled at once."""
from __future__ import annotations

import threading
import time

import pytest

from app import export_jobs


def test_renders_run_one_at_a_time_in_order():
    running, seen, order = [], [], []

    def render(n):
        running.append(n)
        seen.append(len(running))
        time.sleep(0.05)
        order.append(n)
        running.remove(n)

    futures = [export_jobs.ExportJob(str(n)).submit(lambda n=n: render(n)) for n in range(4)]
    for f in futures:
        f.result(5)
    assert order == [0, 1, 2, 3]
    assert set(seen) == {1}


def test_a_waiting_export_is_cancelled_without_running():
    release, ran = threading.Event(), []
    first = export_jobs.ExportJob("a").submit(lambda: release.wait(5))
    job = export_jobs.ExportJob("b")
    waiting = job.submit(lambda: ran.append(1))
    job.cancel()
    assert waiting.cancelled()
    release.set()
    first.result(5)
    export_jobs.ExportJob("c").submit(lambda: None).result(5)
    assert ran == []


def test_a_failed_render_does_not_block_the_queue():
    def boom():
        raise RuntimeError("x")

    with pytest.raises(RuntimeError):
        export_jobs.ExportJob("a").submit(boom).result(5)
    assert export_jobs.ExportJob("b").submit(lambda: 7).result(5) == 7
