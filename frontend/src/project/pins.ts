/** Pinned moments when a clip gets another recording: they go to the same words. */
import type { Segment, Word } from "../captions/types";
import { findReadings } from "./api";
import { pinsOf, type Moment } from "./ops";
import type { Output, Take, Was } from "./types";

export const wordsOf = (list: Segment[]): Word[] => list.flatMap((s) => (s.words?.length ? s.words : [{ start: s.start, end: s.end, text: s.text }]));
export const wordsIn = (words: Word[], t: Take): Word[] => words.filter((w) => (w.start + w.end) / 2 > t.in_sec && (w.start + w.end) / 2 < t.out_sec);

/** Where the pinned moments of a clip are in `to`. A promise only when there are any. `text` is what should be said. */
export function carryPins(o: Output, clip: string, from: Take, line: Segment[], to: Take, said: Segment[], text: string | null): Moment[] | Promise<Moment[]> {
  const pins = pinsOf(o, clip);
  return pins.length ? find(pins, from, wordsIn(wordsOf(line), from), to, wordsIn(wordsOf(said), to), text) : [];
}

type Pinned = { at: number; was?: Was | null };

async function find(pins: Pinned[], from: Take, line: Word[], to: Take, said: Word[], text: string | null): Promise<Moment[]> {
  const readings = line.length && said.length
    ? await findReadings(line, said, pins.map((p) => p.at), { text, edges: [from.in_sec, from.out_sec], into: [to.in_sec, to.out_sec] }) : [];
  const best = readings.sort((a, b) => b.score - a.score)[0];
  // Nothing to go by but the length. Even then the edges are the edges.
  const k = (to.out_sec - to.in_sec) / (from.out_sec - from.in_sec);
  const guess = ({ at }: Pinned) => ({
    at: Math.min(Math.max(to.in_sec + (at - from.in_sec) * k, to.in_sec), to.out_sec),
    sure: Math.min(Math.abs(at - from.in_sec), Math.abs(at - from.out_sec)) < 1e-3,
  });
  return pins.map((p, i) => {
    // The recording where its word was is back.
    if (p.was && p.was.media_id === to.media_id && p.was.at >= to.in_sec - 1e-3 && p.was.at <= to.out_sec + 1e-3) return { at: p.was.at, was: null };
    const { at, sure } = best ? best.moments[i] : guess(p);
    return { at, was: p.was ?? (sure ? null : { media_id: from.media_id, at: p.at }) };
  });
}
