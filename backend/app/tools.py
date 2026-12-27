"""The programs that Cut/Storm needs beside itself."""
from __future__ import annotations

import functools
import importlib.metadata
import re
import shutil
import subprocess
import sys
from pathlib import Path


def _version(command: list[str]) -> str | None:
    try:
        said = subprocess.run(command, capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    found = re.search(r"\d+(?:\.\d+)+\S*", said)
    return found[0] if found else None


@functools.lru_cache(maxsize=1)
def javascript() -> dict | None:
    """What runs the JavaScript of sites like YouTube for yt-dlp: {name, path, version}."""
    for name in ("deno", "node", "bun"):
        # Installed with the backend it lies beside its Python, which need not be on the PATH.
        beside = Path(sys.executable).parent / name
        path = str(beside) if beside.exists() else shutil.which(name)
        version = _version([path, "--version"]) if path else None
        if version:
            return {"name": name, "path": path, "version": version}
    return None


def _yt_dlp() -> str | None:
    try:
        return importlib.metadata.version("yt-dlp")
    except importlib.metadata.PackageNotFoundError:
        return None


@functools.lru_cache(maxsize=1)
def found() -> dict:
    """Versions, and None for what is missing."""
    runs = javascript()
    return {
        "ffmpeg": _version(["ffmpeg", "-version"]),
        "yt_dlp": _yt_dlp(),
        "javascript": f"{runs['name']} {runs['version']}" if runs else None,
    }
