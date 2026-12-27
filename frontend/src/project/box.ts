/** Puts a picture at a place of the frame. */
import type { Rect } from "./timeline";

/** Browsers lay elements out on whole pixels, and a slow move would shake. So the place for `rest` is laid out,
 * and the way from there to `now` is a transform. */
export function boxAt(rest: Rect, now: Rect, target: [number, number]): Partial<CSSStyleDeclaration> {
  const [x, y, w, h] = rest;
  const still = rest.every((v, i) => Math.abs(v - now[i]) < 1e-3);
  return {
    left: `${(x / target[0]) * 100}%`, top: `${(y / target[1]) * 100}%`,
    width: `${(w / target[0]) * 100}%`, height: `${(h / target[1]) * 100}%`,
    transformOrigin: "0 0",
    transform: still ? "none" : `translate(${((now[0] - x) / w) * 100}%, ${((now[1] - y) / h) * 100}%) scale(${now[2] / w}, ${now[3] / h})`,
  };
}
