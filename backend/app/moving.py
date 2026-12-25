"""Filters for a picture that moves by fractions of a pixel. ffmpeg's crop and scale only know whole
ones, and slow moves would shake."""
from __future__ import annotations

from .timeline import Rect

# Around the picture, so that its edge is mixed with what is next to it.
EDGE = 8


def table(values: list[float]) -> str:
    """An ffmpeg expression that gives these values, one for each frame."""
    # As few straight lines as follow them closely.
    knots = [0]
    while knots[-1] < len(values) - 1:
        a = knots[-1]
        b, step = a + 1, 1
        while b + step < len(values) and _straight(values, a, b + step):
            b += step
            step *= 2
        while step > 1:
            step //= 2
            if b + step < len(values) and _straight(values, a, b + step):
                b += step
        knots.append(b)

    def piece(lo: int, hi: int) -> str:
        if hi - lo > 1:
            middle = (lo + hi) // 2
            return f"if(lt(on-1,{knots[middle]}),{piece(lo, middle)},{piece(middle, hi)})"
        a, b = knots[lo], knots[hi]
        slope = (values[b] - values[a]) / (b - a)
        return f"{values[a]:.4f}" if abs(values[b] - values[a]) < 1e-4 else f"({values[a]:.4f}+(on-1-{a})*{slope:.7f})"

    # The filter counts frames from one.
    return piece(0, len(knots) - 1) if len(knots) > 1 else f"{values[0]:.4f}"


def _straight(v: list[float], a: int, b: int) -> bool:
    slope = (v[b] - v[a]) / (b - a)
    return all(abs(v[a] + slope * (i - a) - v[i]) < 0.004 for i in range(a + 1, b))


def moving_steps(size: tuple[int, int], rects: list[Rect], target: tuple[int, int], around: str | None) -> list[str]:
    """Filters that show a picture of `size` at `rects`, one for each frame. `around` is the colour next to it.
    None: nothing is there, and the picture comes out as yuva420p, multiplied by its alpha."""
    (w, h), (tw, th) = size, target
    # No larger than it is ever seen, and never enlarged beforehand.
    k = min(1.0, max(r[2] for r in rects) / w)
    sw, sh = (max(2, round(v * k / 2) * 2) for v in (w, h))
    steps = [f"scale={sw}:{sh}:out_color_matrix=bt709:out_range=tv"]
    steps += ["format=yuv420p"] if around else ["format=yuva444p", "premultiply=inplace=1", "format=yuva420p"]
    beside = around or "black@0"
    steps.append(f"pad={sw + 2 * EDGE}:{sh + 2 * EDGE}:{EDGE}:{EDGE}:{beside}")
    # Where the picture fills the frame, its last pixels must not mix with the colour behind them.
    side = EDGE if around and all(r[0] <= 0.01 and r[0] + r[2] >= tw - 0.01 for r in rects) else 0
    end = EDGE if around and all(r[1] <= 0.01 and r[1] + r[3] >= th - 0.01 for r in rects) else 0
    if side or end:
        steps.append(f"fillborders=left={side}:right={side}:top={end}:bottom={end}:mode=smear")
    # What comes out is as large as what goes in, and at least as large as the frame.
    pw, ph = max(tw, sw + 2 * EDGE), max(th, sh + 2 * EDGE)
    if (pw, ph) != (sw + 2 * EDGE, sh + 2 * EDGE):
        steps.append(f"pad={pw}:{ph}:0:0:{beside}")

    def edges(own: int, whole: int, place: int, length: int) -> tuple[str, str]:
        near, far = [], []
        for r in rects:
            scale = own / r[length]
            # Pixels are measured from their middle.
            first = EDGE - r[place] * scale + (scale - 1) / 2
            near.append(first)
            far.append(first + whole * scale)
        return table(near), table(far)

    (x0, x1), (y0, y1) = edges(sw, pw, 0, 2), edges(sh, ph, 1, 3)
    steps.append(
        f"perspective=x0='{x0}':x2='{x0}':x1='{x1}':x3='{x1}':y0='{y0}':y1='{y0}':y2='{y1}':y3='{y1}'"
        ":interpolation=cubic:eval=frame"
    )
    return [*steps, f"crop={tw}:{th}:0:0:exact=1"]
