"""The phone port: what it gives without a key, and how a phone gets one."""
from __future__ import annotations

import socket
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app import phones as phones_mod, storage
from app.main import app
from app.phones import COOKIE, Phones, device_name

LAN = "http://192.168.1.5"
SOCKET = f"ws://192.168.1.5:{phones_mod.PORT}/ws/progress/exports"  # the test client only takes the port from here


@pytest.fixture
def phones(tmp_path, monkeypatch):
    (tmp_path / "uploads").mkdir()
    (tmp_path / "outputs").mkdir()
    (tmp_path / "static").mkdir()
    (tmp_path / "static" / "index.html").write_text("page")
    monkeypatch.setattr(storage, "UPLOADS_DIR", tmp_path / "uploads")
    monkeypatch.setattr(storage, "OUTPUTS_DIR", tmp_path / "outputs")
    monkeypatch.setattr(storage, "STATIC_DIR", tmp_path / "static")
    fresh = Phones()
    monkeypatch.setattr(phones_mod, "phones", fresh)
    monkeypatch.setattr("app.routes_phones.phones", fresh)
    return fresh


@pytest.fixture
def phone(phones):
    return TestClient(app, base_url=f"{LAN}:{phones_mod.PORT}")


def pair(phones, phone) -> None:
    assert phone.post("/api/phones/claim", json={"code": phones.new_code()}).status_code == 200


def test_every_route_needs_a_key(phones, phone):
    open_without = set()
    for route in app.routes:
        path = getattr(route, "path", "")
        for method in getattr(route, "methods", None) or ():
            filled = path
            for name in getattr(route, "param_convertors", {}):
                filled = filled.replace("{%s}" % name, "1" * 16)
            if phone.request(method, filled).status_code != 401:
                open_without.add((method, path))
    assert open_without == {("POST", "/api/phones/claim")}
    assert phone.get("/health").status_code == 401 and phone.get("/no/such").status_code == 401
    assert phone.get("/..%2f..%2fuploads").status_code == 401


def test_sockets_need_a_key(phones, phone):
    with pytest.raises(WebSocketDisconnect), phone.websocket_connect(SOCKET) as ws:
        ws.receive_text()
    pair(phones, phone)
    with phone.websocket_connect(SOCKET):
        pass


def test_a_code_pairs_one_phone_once(phones, phone):
    code = phones.new_code()
    assert phone.post("/api/phones/claim", json={"code": "WRONG2"}).status_code == 403
    r = phone.post("/api/phones/claim", json={"code": code.lower()}, headers={"user-agent": "Mozilla/5.0 (iPhone; CPU"})
    assert r.json() == {"name": "iPhone"}
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie
    assert phone.get("/api/projects").status_code == 200
    assert phone.get("/api/phones/me").json() == {"phone": "iPhone", "local": False}
    other = TestClient(app, base_url=f"{LAN}:{phones_mod.PORT}")
    assert other.post("/api/phones/claim", json={"code": code}).status_code == 403
    # The key itself is not on the disk, and a restart keeps the phone.
    assert phone.cookies[COOKIE] not in phones_mod._file().read_text()
    assert Phones().by_key(phone.cookies[COOKIE])["name"] == "iPhone"


def test_a_code_dies_with_its_panel(phones, phone, monkeypatch):
    code = phones.new_code()
    now = time.monotonic()
    monkeypatch.setattr(phones_mod.time, "monotonic", lambda: now + 10)
    assert phones.code(keep=True) == code
    monkeypatch.setattr(phones_mod.time, "monotonic", lambda: now + 20)
    assert phones.code() == code
    monkeypatch.setattr(phones_mod.time, "monotonic", lambda: now + 30)
    assert phone.post("/api/phones/claim", json={"code": code}).status_code == 403


def test_guessing_is_slowed_down(phones, phone):
    codes = [phone.post("/api/phones/claim", json={"code": "AAAAAA"}).status_code for _ in range(21)]
    assert codes[-1] == 429 and set(codes[:-1]) == {403}


def test_a_removed_phone_is_out_at_once(phones, phone):
    pair(phones, phone)
    desktop = TestClient(app)
    listed = desktop.get("/api/phones").json()["phones"]
    assert len(listed) == 1 and "key" not in listed[0]
    with phone.websocket_connect(SOCKET) as ws:
        assert desktop.delete(f"/api/phones/{listed[0]['id']}").status_code == 200
    assert phone.get("/api/projects").status_code == 401


def test_phones_do_not_manage_phones(phones, phone):
    pair(phones, phone)
    assert phone.post("/api/phones/code").status_code == 403
    assert phone.get("/api/phones").status_code == 403
    assert phone.delete(f"/api/phones/{phones.listed()[0]['id']}").status_code == 403


def test_other_sites_are_refused_on_the_phone_port_too(phones, phone):
    pair(phones, phone)
    assert phone.get("/api/projects", headers={"origin": "http://evil.example"}).status_code == 403


async def test_the_port_opens_with_the_first_code(phones, monkeypatch):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    monkeypatch.setattr(phones_mod, "PORT", port)
    listener = phones_mod.PhoneListener()
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as client:
        with pytest.raises(httpx.ConnectError):
            await client.get("/")
        await listener.start(app)
        assert listener.listening
        assert (await client.get("/api/projects")).status_code == 401
        assert (await client.post("/api/phones/claim", json={"code": phones.new_code()})).status_code == 200
        assert (await client.get("/api/projects")).status_code == 200
        await listener.stop()
        with pytest.raises(httpx.ConnectError):
            await client.get("/api/projects")


def test_device_names():
    assert device_name("Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/X) Chrome") == "Pixel 8"
    assert device_name("Mozilla/5.0 (Linux; Android 10; K) Chrome") == "Android phone"
