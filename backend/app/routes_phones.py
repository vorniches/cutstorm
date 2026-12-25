"""API: pairing phones and listing them."""
from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .phones import COOKIE, COOKIE_AGE, PORT, TooManyClaims, addresses, device_name, listener, on_phone_port, phones

router = APIRouter()


class Claim(BaseModel):
    code: str = Field(min_length=1, max_length=32)


@router.get("/api/phones")
def list_phones(panel: bool = False) -> dict:
    """`panel`: asked by the open panel, which keeps its code alive."""
    return {"phones": phones.listed(), "code": phones.code(keep=panel), "listening": listener.listening, "error": listener.error}


@router.post("/api/phones/code")
async def make_code(request: Request) -> dict:
    """A code for one phone. Opens the port for phones when it is not open yet."""
    await listener.start(request.app)
    if listener.error:
        raise HTTPException(status_code=503, detail=listener.error)
    return {"code": phones.new_code(), "port": PORT, **addresses()}


@router.delete("/api/phones/code")
def drop_code() -> dict:
    phones.drop_code()
    return {"ok": True}


@router.post("/api/phones/claim")
def claim(req: Claim, request: Request, response: Response) -> dict:
    name = device_name(request.headers.get("user-agent", ""))
    try:
        key = phones.claim(req.code, name)
    except TooManyClaims:
        raise HTTPException(status_code=429, detail="Too many attempts. Wait a minute.")
    if key is None:
        raise HTTPException(status_code=403, detail="This code no longer works. Show a new one on the computer.")
    response.set_cookie(COOKIE, key, max_age=COOKIE_AGE, httponly=True, samesite="strict", path="/")
    return {"name": name}


@router.get("/api/phones/me")
def me(request: Request) -> dict:
    """Where the page was opened. On a phone that is not paired the gate answers 401."""
    phone = request.scope.get("phone")
    return {"phone": phone["name"] if phone else None, "local": not on_phone_port(request.scope)}


@router.delete("/api/phones/{phone_id}")
async def remove_phone(phone_id: str) -> dict:
    if not await phones.remove(phone_id):
        raise HTTPException(status_code=404, detail="no such phone")
    return {"ok": True}
