/** The text of a clip: what should be said in it, spelled as it should be. */
import type { Segment, Word } from "../captions/types";
import type { Reading } from "./api";
import { wordsIn, wordsOf } from "./pins";
import { transcriptOf } from "./timeline";
import type { Clip, Media, Project } from "./types";

export const textOf = (words: Word[]): string => words.map((w) => w.text.trim()).join(" ");

/** The text of a clip. A page knows its own: what it "says" was written, not heard. */
export function lineOf(project: Project, transcripts: Record<string, Segment[]>, m: Media | null | undefined, clip: Clip): string | null {
  return clip.line?.trim() || (m?.live ? textOf(wordsIn(wordsOf(transcriptOf(project, transcripts, clip.media_id)), clip)) : "") || null;
}

const plain = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** How many words the first parts of two texts have in common, for every length of both. */
function common(a: string[], b: string[]): number[][] {
  const t = [new Array<number>(b.length + 1).fill(0)];
  for (let i = 1; i <= a.length; i++) {
    const row = [0];
    for (let j = 1; j <= b.length; j++) row.push(a[i - 1] === b[j - 1] ? t[i - 1][j - 1] + 1 : Math.max(t[i - 1][j], row[j - 1]));
    t.push(row);
  }
  return t;
}

/** Divide a text where its clip is cut. `said` are the words of the clip. */
export function divideLine(line: string, said: Word[], at: number): [string, string] {
  const words = line.split(/\s+/).filter(Boolean);
  const texts = words.map(plain);
  const before = said.filter((w) => (w.start + w.end) / 2 < at).map((w) => plain(w.text));
  const after = said.filter((w) => (w.start + w.end) / 2 >= at).map((w) => plain(w.text));
  const head = common(texts, before);
  const tail = common([...texts].reverse(), [...after].reverse());
  const n = texts.length;
  const score = texts.concat("").map((_, k) => head[k][before.length] + tail[n - k][after.length]);
  const best = Math.max(...score);
  const first = score.indexOf(best);
  const last = score.lastIndexOf(best);
  // Between the two are words that were heard otherwise. They go to the side that has such words.
  const loose = (row: number[], length: number) => length - row.indexOf(row[length]);
  const left = loose(head[first], before.length);
  const right = loose(tail[n - last], after.length);
  const k = first + (left + right ? Math.round(((last - first) * left) / (left + right)) : 0);
  return [words.slice(0, k).join(" "), words.slice(k).join(" ")];
}

/** The texts of the parts of a clip. */
export function divideInto(line: string, said: Word[], cuts: number[]): string[] {
  const out: string[] = [];
  let rest = line;
  let words = said;
  for (const at of cuts) {
    const [head, tail] = divideLine(rest, words, at);
    out.push(head);
    rest = tail;
    words = words.filter((w) => (w.start + w.end) / 2 >= at);
  }
  return [...out, rest];
}

/** Put the spelling of the text into a transcript. */
export function respell(list: Segment[], spelling: Reading["spelling"]): Segment[] {
  return spelling.reduce((all, c) => all.map((s) => {
    const own = s.words ?? [];
    const i = own.findIndex((w) => Math.abs(w.start - c.start) < 1e-3);
    const j = own.findIndex((w) => Math.abs(w.end - c.end) < 1e-3);
    if (i < 0 || j < i) return s;
    const words = [...own.slice(0, i), ...c.words, ...own.slice(j + 1)];
    return { ...s, words, text: textOf(words) };
  }), list);
}
