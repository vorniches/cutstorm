/** Hold something, then move it. A mouse need not wait when `now` is set. */
export function holdAndMove(e: React.PointerEvent, now: boolean, on: {
  start: () => void; move: (e: PointerEvent) => void; end: (dropped: boolean) => void;
}): void {
  const target = e.currentTarget as HTMLElement;
  const { pointerId, clientX: x0, clientY: y0 } = e;
  let live = false;
  const start = () => {
    live = true;
    target.setPointerCapture(pointerId);
    navigator.vibrate?.(15);
    on.start();
  };
  const timer = now ? undefined : setTimeout(start, 300);
  // Once something is held the page must not scroll under it.
  const still = (t: TouchEvent) => live && t.preventDefault();
  const move = (m: PointerEvent) => {
    if (m.pointerId !== pointerId) return;
    const far = Math.hypot(m.clientX - x0, m.clientY - y0);
    if (!live) {
      if (now && far > 5) start();
      else if (far > 10) end();
      if (!live) return;
    }
    on.move(m);
  };
  const end = (u?: PointerEvent) => {
    if (u && u.pointerId !== pointerId) return;
    clearTimeout(timer);
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    target.removeEventListener("touchmove", still);
    if (!live) return;
    // Letting go is not a click.
    const swallow = (c: Event) => c.stopPropagation();
    window.addEventListener("click", swallow, true);
    setTimeout(() => window.removeEventListener("click", swallow, true));
    on.end(u?.type === "pointerup");
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  target.addEventListener("touchmove", still, { passive: false });
}
