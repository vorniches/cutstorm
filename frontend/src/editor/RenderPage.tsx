import { useEffect, useState } from "react";
import { boxStyle, CaptionText } from "../captions/CaptionBox";
import type { Position, Segment, Size, Style } from "../captions/types";
import { loadFonts } from "../fonts";
import { Watermark } from "./Watermark";

type RenderState = { dims: { w: number; h: number }; segments: Segment[]; style: Style; position: Position; size: Size; watermark: boolean };

/**
 * The page the export photographs captions from, at the exact size of the output.
 * Not for people. The backend gives it a state with `__setRenderState`, a moment
 * with `__setFrameTime`, and waits for `__renderReady`.
 */
export function RenderPage() {
  const [state, setState] = useState<RenderState | null>(null);
  const [{ time }, setMoment] = useState({ time: 0 });

  useEffect(() => {
    void loadFonts();
    // Transparent, or the background would cover the video.
    for (const el of [document.documentElement, document.body]) el.style.background = "transparent";
    const w = window as any;
    w.__setFrameTime = (t: number) => {
      w.__renderReady = false;
      setMoment({ time: t }); // a new object, so the same moment also renders
    };
    w.__setRenderState = setState;
  }, []);

  useEffect(() => {
    const id = requestAnimationFrame(() => ((window as any).__renderReady = true));
    return () => cancelAnimationFrame(id);
  });

  if (!state) return <div data-testid="render-waiting" />;
  return (
    <div data-testid="render-canvas" style={{ position: "relative", width: state.dims.w, height: state.dims.h, overflow: "hidden" }}>
      <div className="overlay" style={boxStyle(state.position, state.size)}>
        <CaptionText segments={state.segments} style={state.style} time={time} still />
      </div>
      {state.watermark && <Watermark />}
    </div>
  );
}
