import functools
import http.server
import os
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

FIXTURES_DIR = Path(__file__).parent / "fixtures"
SAMPLE_VIDEO = FIXTURES_DIR / "sample_5s.mp4"

_TMP_ROOT = Path(tempfile.mkdtemp(prefix="cutstorm-test-"))
# The app warms up its model on startup; without this the first run downloads large-v3.
os.environ.setdefault("WHISPER_MODEL", "tiny")
os.environ.setdefault("ALLOWED_HOSTS", "testserver")  # what TestClient calls itself
os.environ.setdefault("UPLOADS_DIR", str(_TMP_ROOT / "uploads"))
os.environ.setdefault("OUTPUTS_DIR", str(_TMP_ROOT / "outputs"))
os.environ.setdefault("MODELS_DIR", str(_TMP_ROOT / "models"))


def _generate_sample() -> None:
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    if SAMPLE_VIDEO.exists():
        return
    cmd = [
        "ffmpeg",
        "-y",
        "-f", "lavfi", "-i", "testsrc=duration=5:size=320x240:rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "ultrafast",
        "-c:a", "aac", "-shortest",
        str(SAMPLE_VIDEO),
    ]
    subprocess.run(cmd, check=True, capture_output=True)


@pytest.fixture(autouse=True)
def watermark(monkeypatch):
    """Off, unless a test turns it on with `watermark(True)`."""
    from app import settings
    choose = lambda on: monkeypatch.setattr(settings, "watermark", lambda: on)  # noqa: E731
    choose(False)
    return choose


@pytest.fixture(scope="session")
def sample_video() -> Path:
    _generate_sample()
    return SAMPLE_VIDEO


@pytest.fixture
def overlay_page(monkeypatch):
    """Serves the built frontend, which the renderer opens to draw the subtitles."""
    dist = ROOT.parent / "frontend" / "dist"
    static = Path(os.environ.get("STATIC_DIR", dist))
    if not (static / "index.html").exists():
        pytest.skip("the frontend is not built")
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(static))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("RENDER_URL", f"http://127.0.0.1:{server.server_port}/?render=1")
    yield
    server.shutdown()
