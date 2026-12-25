import { gesture } from "../project/store";

/** Follow a pointer until it is lifted: one step of undo. */
export function follow(e: React.PointerEvent, move: (dx: number, dy: number) => void, tap?: () => void): void {
  e.stopPropagation();
  const target = e.currentTarget as HTMLElement;
  target.setPointerCapture(e.pointerId);
  const [x, y] = [e.clientX, e.clientY];
  let moved = false;
  const done = gesture();
  const onMove = (m: PointerEvent) => {
    if (!moved && Math.hypot(m.clientX - x, m.clientY - y) < 5) return;
    moved = true;
    move(m.clientX - x, m.clientY - y);
  };
  const onUp = (u: PointerEvent) => {
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", onUp);
    target.removeEventListener("pointercancel", onUp);
    done();
    if (!moved && u.type === "pointerup") tap?.();
  };
  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", onUp);
  target.addEventListener("pointercancel", onUp);
}
