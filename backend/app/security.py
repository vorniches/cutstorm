"""Who may talk to the server, and which addresses the server may fetch from.

Cut/Storm has no accounts: it trusts whoever can reach it. That must not include
the other sites open in the same browser, nor let a pasted link read something
from the local network.
"""
from __future__ import annotations

import functools
import ipaddress
import os
import socket
from urllib.parse import urlparse

from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from .phones import local_name


@functools.lru_cache(maxsize=1)
def _own_name() -> str | None:
    return local_name()


def _allowed_hosts() -> set[str]:
    given = f"{os.environ.get('ALLOWED_HOSTS', '')},{os.environ.get('PHONE_HOST', '')},{_own_name() or ''}"
    return {h.strip().lower() for h in given.split(",") if h.strip()}


def _hostname(netloc: str) -> str:
    try:
        return (urlparse(f"//{netloc}").hostname or "").lower()
    except ValueError:
        return ""


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def _is_local(host: str) -> bool:
    if host == "localhost" or host.endswith(".localhost"):
        return True
    return _is_ip(host) and ipaddress.ip_address(host).is_loopback


def request_allowed(host: str | None, origin: str | None) -> bool:
    """A request is refused when it was sent by a page of another site.

    Host: a name we don't know may be someone's domain pointed at this machine
    (DNS rebinding); plain IP addresses and localhost can't be.
    Origin: browsers add it to requests made by pages. Programs send none.
    Pages on this machine (the Vite dev server) are fine.
    """
    allowed = _allowed_hosts()
    name = _hostname(host or "")
    if not (_is_local(name) or _is_ip(name) or name in allowed):
        return False
    if origin is None:
        return True
    try:
        source = urlparse(origin)
        origin_name = (source.hostname or "").lower()
    except ValueError:
        return False
    return source.netloc.lower() == (host or "").lower() or _is_local(origin_name) or origin_name in allowed


class SameSiteOnly:
    """ASGI middleware applying `request_allowed` to HTTP and WebSocket requests."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] in ("http", "websocket"):
            headers = {k.lower(): v.decode("latin-1") for k, v in scope["headers"]}
            if not request_allowed(headers.get(b"host"), headers.get(b"origin")):
                if scope["type"] == "websocket":
                    await receive()
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    await PlainTextResponse(
                        "Request from another site refused. If this is your own address, add it to ALLOWED_HOSTS.",
                        status_code=403,
                    )(scope, receive, send)
                return
        await self.app(scope, receive, send)


# Proxy and VPN clients answer DNS with addresses from this range and forward the
# connection to the real host.
_FAKE_IP_RANGE = ipaddress.ip_network("198.18.0.0/15")


def is_public_url(url: str) -> bool:
    """True for an http(s) link to a host on the public internet. Resolves the
    name, so call it off the event loop."""
    try:
        parsed = urlparse(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https") or not host:
        return False
    try:
        # Also turns the odd spellings (127.1, 2130706433, 0x7f.1) into addresses.
        found = socket.getaddrinfo(host, port or 443, type=socket.SOCK_STREAM)
    except socket.gaierror:
        # Nothing to connect to; the download reports it in its own words.
        return not _is_local(host.rstrip(".").lower())
    except (OSError, UnicodeError):
        return False
    return all(_is_public(str(entry[4][0])) for entry in found)


def _is_public(address: str) -> bool:
    ip = ipaddress.ip_address(address.split("%", 1)[0])
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.version == 4 and ip in _FAKE_IP_RANGE:
        return True
    return ip.is_global and not ip.is_multicast
