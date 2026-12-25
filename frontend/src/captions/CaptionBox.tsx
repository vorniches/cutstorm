import type { ReactNode } from "react";
import { chunksBySentence } from "./chunks";
import { styleToCss } from "./css";
import type { Position, Segment, Size, Style, Word } from "./types";

function wordsOf(seg: Segment): Word[] {
  if (seg.words && seg.words.length) return seg.words;
  const toks = seg.text.trim().split(/\s+/).filter(Boolean);
  if (!toks.length) return [];
  const step = Math.max(seg.end - seg.start, 0.01) / toks.length;
  return toks.map((t, i) => ({ start: seg.start + i * step, end: seg.start + (i + 1) * step, text: t }));
}

/** The last one that has started: none is skipped, and gaps show nothing new. */
function latest(starts: number[], t: number): number {
  let found = -1;
  for (let i = 0; i < starts.length && starts[i] <= t; i++) found = i;
  return found;
}

export function segmentAt<S extends Segment>(segments: S[], t: number): S | null {
  return segments.find((s) => t >= s.start && t <= s.end) ?? null;
}

/** What is on screen at a moment. The export photographs this, the preview shows it. */
export function CaptionText({ segments, style, time, still = false }: {
  segments: Segment[]; style: Style; time: number; still?: boolean;
}) {
  const seg = segmentAt(segments, time);
  let body: ReactNode = "";
  let raw = "";
  if (seg && style.mode === "phrase") {
    body = raw = seg.text;
  } else if (seg) {
    const chunks = chunksBySentence(wordsOf(seg), Math.max(1, style.words_per_chunk));
    const chunk = chunks[latest(chunks.map((c) => c[0].start), time)] ?? [];
    raw = chunk.map((w) => w.text).join(" ");
    const active = latest(chunk.map((w) => w.start), time);
    body = style.mode === "word" ? raw : chunk.map((w, i) => (
      <span
        key={i}
        data-active={i === active ? "1" : "0"}
        style={{
          color: i === active ? style.active_word_color : undefined,
          fontWeight: i === active ? 700 : undefined,
          transition: still ? "none" : "color 80ms ease",
        }}
      >
        {w.text}
        {i < chunk.length - 1 ? " " : ""}
      </span>
    ));
  }
  const fit = style.bg_fit
    ? {
      maxWidth: "100%", display: raw ? undefined : "none",
      marginLeft: style.alignment === "right" ? "auto" : undefined, marginRight: style.alignment === "left" ? "auto" : undefined,
    }
    : { width: "100%" };
  return (
    <div style={{ ...styleToCss(style), ...fit }} data-testid="subtitle-text" data-raw={raw}>
      {body}
    </div>
  );
}

export const boxStyle = (position: Position, size: Size) => ({
  left: `${position.x_pct}%`, top: `${position.y_pct}%`, width: `${size.w_pct}%`, height: `${size.h_pct}%`,
});
