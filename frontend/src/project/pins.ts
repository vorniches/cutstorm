/** Pinned moments when a clip gets another recording: they go to the same words. */
import type { Segment, Word } from "../captions/types";
import { findReadings } from "./api";
import { pinsOf, type Moment } from "./ops";
import type { Output, Take } from "./types";

export const wordsOf = (list: Segment[]): Word[] => list.flatMap((s) => (s.words?.length ? s.words : [{ start: s.start, end: s.end, text: s.text }]));
export const wordsIn = (words: Word[], t: Take): Word[] => words.filter((w) => (w.start + w.end) / 2 > t.in_sec && (w.start + w.end) / 2 < t.out_sec);

/** Where the pinned moments of a clip are in `to`. A promise only when there are any. */
export function carryPins(o: Output, clip: string, from: Take, line: Segment[], to: Take, said: Segment[]): Moment[] | Promise<Moment[]> {
  const pins = pinsOf(o, clip);
  return pins.length ? find(pins, from, wordsIn(wordsOf(line), from), to, wordsIn(wordsOf(said), to)) : [];
}

async function find(pins: number[], from: Take, line: Word[], to: Take, said: Word[]): Promise<Moment[]> {
  const readings = line.length && said.length ? await findReadings(line, said, pins) : [];
  const best = readings.sort((a, b) => b.score - a.score)[0];
  const within = (t: number) => Math.min(Math.max(t, to.in_sec), to.out_sec);
  if (best) return best.moments.map((m) => ({ at: within(m.at), sure: m.sure }));
  // Nothing to go by but the length.
  const k = (to.out_sec - to.in_sec) / (from.out_sec - from.in_sec);
  return pins.map((t) => ({ at: within(to.in_sec + (t - from.in_sec) * k), sure: false }));
}
