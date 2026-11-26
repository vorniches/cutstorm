"""Saved project presets: style, placement and canvas applied when a project
is created through the API (`POST /api/projects`, field `preset`)."""

from __future__ import annotations

from .models import Canvas, Position, Size, Style

# Vertical shorts: 1080x1920, short word-by-word chunks in the lower third,
# large bold text with a heavy outline, no watermark.
SHORTS = {
    "style": Style(
        font_family="Anton",
        font_size=78,
        bold=True,
        uppercase=False,
        text_color="#FFFFFF",
        outline_color="#000000",
        outline_width=5,
        shadow_offset=2,
        shadow_color="#000000",
        alignment="center",
        mode="karaoke",
        words_per_chunk=3,
        active_word_color="#FFD400",
    ),
    "position": Position(x_pct=8.0, y_pct=68.0),
    "size": Size(w_pct=84.0, h_pct=12.0),
    "canvas": Canvas(mode="preset", preset="9:16"),
    "watermark": False,
}

PRESETS: dict[str, dict] = {"shorts": SHORTS}


def preset_project(name: str) -> dict:
    """Project-state fields of a preset, ready to merge into meta["project"]."""
    if name not in PRESETS:
        raise KeyError(name)
    p = PRESETS[name]
    return {
        "style": p["style"].model_dump(),
        "position": p["position"].model_dump(),
        "size": p["size"].model_dump(),
        "canvas": p["canvas"].model_dump(),
        "display_mode": p["style"].mode,
        "use_subs": True,
        "watermark": p["watermark"],
        "preset": name,
    }
