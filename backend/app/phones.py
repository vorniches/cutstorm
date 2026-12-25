"""Phones that may use this Cut/Storm.

Phones come in through a port of their own. On it everything but the page itself
needs a key, which a phone gets once, in exchange for the code it scanned. The
first port has no login and stays closed to the network. Which of the two a
request came to decides, not its address: behind Docker the desktop browser does
not look local either.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import secrets
import socket
import subprocess
import sys
import time
from http.cookies import SimpleCookie
from pathlib import Path

import uvicorn
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from . import storage

log = logging.getLogger("cutstorm")

PORT = int(os.environ.get("PHONE_PORT") or 8001)
COOKIE = "cutstorm_phone"
COOKIE_AGE = 400 * 24 * 3600  # the longest browsers keep one
CLAIM = "/api/phones/claim"
# An export started from a phone photographs the captions through the phone port;
# the page then needs the list of fonts.
RENDER_HEADER = "x-cutstorm-render"
render_key = secrets.token_urlsafe(32)

# No I, O, 0 or 1: the code can also be read off the screen and typed.
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
CODE_LENGTH = 6
# The panel asks for the state every few seconds; without it the code dies.
CODE_IDLE_SEC = 15
CLAIMS_PER_MINUTE = 20


def _file() -> Path:
    return storage.UPLOADS_DIR.parent / "phones.json"


def _hash(key: str) -> str:
    return hashlib.sha256(key.encode()).hexdigest()


class Phones:
    def __init__(self) -> None:
        self._phones: list[dict] | None = None
        self._code: str | None = None
        self._code_seen = 0.0
        self._claims: list[float] = []
        self._sockets: dict[str, set] = {}
        self.last_active = 0.0

    # ---------- paired phones ----------

    def _all(self) -> list[dict]:
        if self._phones is None:
            try:
                self._phones = json.loads(_file().read_text())
            except (OSError, ValueError):
                self._phones = []
        return self._phones

    def _write(self) -> None:
        storage.atomic_write_text(_file(), json.dumps(self._all()))
        with contextlib.suppress(OSError):
            _file().chmod(0o600)

    def listed(self) -> list[dict]:
        return [{k: p[k] for k in ("id", "name", "paired_at", "seen_at")} for p in self._all()]

    def by_key(self, key: str | None) -> dict | None:
        if not key:
            return None
        hashed = _hash(key)
        phone = next((p for p in self._all() if secrets.compare_digest(p["key"], hashed)), None)
        if phone is not None:
            now = time.time()
            self.last_active = now
            if now - phone["seen_at"] > 60:
                phone["seen_at"] = now
                self._write()
        return phone

    async def remove(self, phone_id: str) -> bool:
        before = len(self._all())
        self._phones = [p for p in self._all() if p["id"] != phone_id]
        self._write()
        for send in list(self._sockets.pop(phone_id, ())):
            with contextlib.suppress(Exception):
                await send({"type": "websocket.close", "code": 4401})
        return len(self._phones) < before

    # ---------- pairing ----------

    def new_code(self) -> str:
        self._code = "".join(secrets.choice(ALPHABET) for _ in range(CODE_LENGTH))
        self._code_seen = time.monotonic()
        return self._code

    def drop_code(self) -> None:
        self._code = None

    def code(self, keep: bool = False) -> str | None:
        if self._code and time.monotonic() - self._code_seen > CODE_IDLE_SEC:
            self._code = None
        if keep and self._code:
            self._code_seen = time.monotonic()
        return self._code

    def claim(self, code: str, name: str) -> str | None:
        """Pair a phone. Returns its key, None for a wrong or used code."""
        now = time.monotonic()
        self._claims = [t for t in self._claims if t > now - 60]
        if len(self._claims) >= CLAIMS_PER_MINUTE:
            raise TooManyClaims
        self._claims.append(now)
        current = self.code()
        if current is None or not secrets.compare_digest(code.strip().upper().encode(), current.encode()):
            return None
        self.drop_code()
        key = secrets.token_urlsafe(32)
        self._all().append({
            "id": secrets.token_hex(8), "name": name, "key": _hash(key),
            "paired_at": time.time(), "seen_at": time.time(),
        })
        self._write()
        log.info("phones.paired name=%r", name)
        return key

    def add_socket(self, phone_id: str, send: Send) -> None:
        self._sockets.setdefault(phone_id, set()).add(send)

    def drop_socket(self, phone_id: str, send: Send) -> None:
        self._sockets.get(phone_id, set()).discard(send)


class TooManyClaims(Exception):
    pass


phones = Phones()


def device_name(user_agent: str) -> str:
    if "iPhone" in user_agent:
        return "iPhone"
    if "iPad" in user_agent:
        return "iPad"
    android = re.search(r"Android [\d.]+; ([^;)]+)", user_agent)
    if android:
        # Chrome says "K" instead of the model.
        model = android.group(1).split(" Build/")[0].strip()
        return model if len(model) > 1 else "Android phone"
    return "Another device"


# ---------- the gate ----------


def on_phone_port(scope: Scope) -> bool:
    server = scope.get("server")
    return bool(server) and server[1] == PORT


def _is_page_file(path: str) -> bool:
    """The page and what it is drawn with. It holds no data of the user."""
    if path == "/" or path.startswith("/fonts/"):
        return True
    root = storage.STATIC_DIR.resolve()
    file = (root / path.lstrip("/")).resolve()
    return file.is_relative_to(root) and file.is_file()


class PhoneGate:
    """ASGI middleware: on the phone port, no key means no answer."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket") or not on_phone_port(scope):
            return await self.app(scope, receive, send)
        path = scope["path"]
        if scope["type"] == "http":
            if path == CLAIM or (scope["method"] in ("GET", "HEAD") and _is_page_file(path)):
                return await self.app(scope, receive, send)
            given = dict(scope["headers"]).get(RENDER_HEADER.encode(), b"")
            if path == "/api/fonts" and secrets.compare_digest(given, render_key.encode()):
                return await self.app(scope, receive, send)
        cookie = SimpleCookie(dict(scope["headers"]).get(b"cookie", b"").decode("latin-1"))
        phone = phones.by_key(cookie[COOKIE].value if COOKIE in cookie else None)
        if scope["type"] == "websocket":
            if phone is None:
                await receive()
                return await send({"type": "websocket.close", "code": 4401})
            phones.add_socket(phone["id"], send)
            try:
                return await self.app(scope, receive, send)
            finally:
                phones.drop_socket(phone["id"], send)
        if phone is None:
            return await JSONResponse({"detail": "this phone is not paired"}, status_code=401)(scope, receive, send)
        if path.startswith("/api/phones") and path != "/api/phones/me":
            return await JSONResponse({"detail": "phones are managed on the computer"}, status_code=403)(scope, receive, send)
        scope["phone"] = phone
        await self.app(scope, receive, send)


# ---------- the second port ----------


class _Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self):
        yield  # the main server handles them and stops this one


class PhoneListener:
    def __init__(self) -> None:
        self._server: _Server | None = None
        self._task: asyncio.Task | None = None
        self.error: str | None = None

    @property
    def listening(self) -> bool:
        return self._server is not None and self._server.started

    async def start(self, app: ASGIApp) -> None:
        if self._task is not None and not self._task.done():
            return
        self.error = None
        family = socket.AF_INET
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("0.0.0.0", PORT))
        except OSError as exc:
            sock.close()
            self.error = f"Port {PORT} is taken by another program. Set PHONE_PORT to a free one."
            log.warning("phones.listen failed: %s", exc)
            return
        self._server = _Server(uvicorn.Config(app, lifespan="off", log_config=None, access_log=False))
        self._task = asyncio.create_task(self._server.serve(sockets=[sock]))
        while not self._server.started and not self._task.done():
            await asyncio.sleep(0.01)
        log.info("phones.listening port=%d", PORT)

    async def stop(self) -> None:
        if self._server is None or self._task is None:
            return
        self._server.should_exit = True
        self._server.force_exit = True
        with contextlib.suppress(Exception, asyncio.CancelledError):
            await asyncio.wait_for(self._task, 3)
        self._server = self._task = None


listener = PhoneListener()


# ---------- where to find this computer ----------


def local_name() -> str | None:
    """The name other devices on the network can open, on macOS only: there
    something always answers for it."""
    if sys.platform != "darwin":
        return None
    try:
        name = subprocess.run(["scutil", "--get", "LocalHostName"], capture_output=True, text=True, timeout=3).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return f"{name.lower()}.local" if name else None


def network_address() -> str | None:
    """This computer's address on the home network. Not the default route's:
    with a VPN on, that is the tunnel."""
    try:
        if sys.platform == "darwin":
            text = subprocess.run(["ifconfig"], capture_output=True, text=True, timeout=3).stdout
            blocks = re.split(r"\n(?=\S)", text)
            found = [(b.split(":", 1)[0], a) for b in blocks for a in re.findall(r"\tinet (\S+)", b)]
        else:
            text = subprocess.run(["ip", "-4", "-o", "addr"], capture_output=True, text=True, timeout=3).stdout
            found = re.findall(r"^\d+: (\S+)\s+inet ([\d.]+)", text, flags=re.M)
    except (OSError, subprocess.SubprocessError):
        return None
    usable = [(name, a) for name, a in found if re.match(r"(en|eth|wl)", name) and not a.startswith(("127.", "169.254."))]
    return min(usable, default=(None, None))[1]


def addresses() -> dict:
    """`url` for the code, and `other` for when that one does not open."""
    given = os.environ.get("PHONE_HOST", "").strip()
    if given:
        hosts = [given]
    elif Path("/.dockerenv").exists():
        hosts = []  # a container only knows its own address
    else:
        hosts = [h for h in (local_name(), network_address()) if h]
    urls = [f"http://{h}:{PORT}/" for h in hosts]
    return {"url": urls[0] if urls else None, "other": urls[1] if len(urls) > 1 else None}


# ---------- staying awake ----------


async def stay_awake(busy) -> None:
    """Keep a Mac from falling asleep while a phone is in use or `busy()` says so."""
    if sys.platform != "darwin":
        return
    while True:
        if time.time() - phones.last_active < 120 or busy():
            proc = await asyncio.create_subprocess_exec("caffeinate", "-i", "-t", "90")
            asyncio.ensure_future(proc.wait())
        await asyncio.sleep(60)
