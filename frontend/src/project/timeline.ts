/** The same as backend/app/timeline.py, for the preview. Both are tested against
 * backend/tests/cases/timeline_cases.json. */
import type { CanvasConfig, Segment, Word } from "../captions/types";
import type { Clip, Effect, Fit, Frame, Insert, Media, Move, Output, Pin, Project, Source, Track } from "./types";

export type Fps = [number, number];
export type Placed = { clip: Clip; firstFrame: number; frames: number; start: number; end: number };

const JOIN_EPS = 1e-3;

export function continues(a: Clip, b: Clip): boolean {
  return a.media_id === b.media_id && Math.abs(a.out_sec - b.in_sec) <= JOIN_EPS;
}

/** Python's rounding: an exact half goes to the even neighbour. */
function round(x: number): number {
  const low = Math.floor(x);
  if (Math.abs(x - low - 0.5) < 1e-9) return low % 2 === 0 ? low : low + 1;
  return Math.round(x);
}

export function place(clips: Clip[], fps: Fps): Placed[] {
  let at = 0;
  return clips.map((clip) => {
    const frames = Math.max(1, round(((clip.out_sec - clip.in_sec) * fps[0]) / fps[1]));
    const placed = { clip, firstFrame: at, frames, start: (at * fps[1]) / fps[0], end: ((at + frames) * fps[1]) / fps[0] };
    at += frames;
    return placed;
  });
}

export type ShownSegment = Segment & {
  clip: string; index: number;
  /** Of a sound under the output: how much later than in its file this is said. */
  moved?: number;
};

/** Captions of the clips in output time. Each says which clip and which segment
 * of the transcript it came from. */
export function captions(placed: Placed[], transcript: (mediaId: string) => Segment[]): ShownSegment[] {
  const out: ShownSegment[] = [];
  placed.forEach((p, i) => {
    const { clip } = p;
    const joinedLeft = i > 0 && continues(placed[i - 1].clip, clip);
    const joinedRight = i + 1 < placed.length && continues(clip, placed[i + 1].clip);
    const shown = (w: Word) => {
      const middle = (w.start + w.end) / 2;
      const left = joinedLeft ? middle >= clip.in_sec : w.end > clip.in_sec;
      const right = joinedRight ? middle < clip.out_sec : w.start < clip.out_sec;
      return left && right;
    };
    const moved = (t: number) => Math.min(Math.max(t, clip.in_sec), clip.out_sec) - clip.in_sec + p.start;
    transcript(clip.media_id).forEach((s, index) => {
      if (s.end <= clip.in_sec || s.start >= clip.out_sec) return;
      const own = s.words ?? [];
      const words = own.filter(shown).map((w) => ({ start: moved(w.start), end: moved(w.end), text: w.text }));
      if (own.length && !words.length) return;
      out.push({
        start: moved(s.start), end: Math.min(moved(s.end), p.end),
        text: words.length ? words.map((w) => w.text).join(" ").trim() : s.text, words, clip: clip.id, index,
      });
    });
  });
  return out;
}

export type Rect = [left: number, top: number, width: number, height: number];

/** Where the whole source picture lands in the target. */
export function framed(
  src: [number, number], target: [number, number], mode: "fill" | "fit", x: number, y: number, zoom: number,
): Rect {
  const [sw, sh] = src;
  const [tw, th] = target;
  const scale = (mode === "fill" ? Math.max : Math.min)(tw / sw, th / sh) * zoom;
  const w = sw * scale;
  const h = sh * scale;
  return [(tw - w) * (w > tw ? x / 100 : 0.5), (th - h) * (h > th ? y / 100 : 0.5), w, h];
}

/** The part of a picture that stands for the whole of it, all 0..1. It goes past the picture where that was moved
 * away from an edge. */
export function region(fit: Fit): Rect {
  const k = 1 / fit.scale;
  return [0.5 - (0.5 + fit.x) * k, 0.5 - (0.5 + fit.y) * k, k, k];
}

/** An insert on the timeline of the output. `before` and `after` are the frames of its motions, outside of `frames`;
 * `from` and `to` are the times with them. */
export type Shown = {
  insert: Insert; firstFrame: number; frames: number; start: number; end: number;
  fps: Fps; before: number; after: number; from: number; to: number;
};

/** Sound under the output, in seconds of it. */
export type Heard = { track: Track; start: number; end: number };

/** Finds pinned moments in the output. */
class Pins {
  private where = new Map<string, number>();
  private total: number;
  constructor(private placed: Placed[], private fps: Fps) {
    placed.forEach((p, i) => !this.where.has(p.clip.id) && this.where.set(p.clip.id, i));
    const last = placed[placed.length - 1];
    this.total = last ? last.firstFrame + last.frames : 0;
  }

  private frames = (sec: number) => round((sec * this.fps[0]) / this.fps[1]);
  private at(i: number): Placed {
    return this.placed[i];
  }
  private frame(i: number, at: number): number {
    const { clip, firstFrame, frames } = this.at(i);
    return firstFrame + Math.min(frames, this.frames(Math.min(Math.max(at, clip.in_sec), clip.out_sec) - clip.in_sec));
  }

  inserts(list: Insert[]): Shown[] {
    const found = list.flatMap((insert) => {
      const i = this.where.get(insert.start.clip);
      return i === undefined ? [] : [{ insert, i, first: this.frame(i, insert.start.at) }];
    }).sort((a, b) => a.first - b.first);
    return found.flatMap(({ insert, i, first }) => {
      const { clip } = this.at(i);
      const { start, end } = insert;
      let last: number;
      if (end === "next") last = found.find((f) => f.first > first)?.first ?? this.total;
      else if (typeof end === "object") {
        const j = this.where.get(end.clip) ?? -1;
        // The clip it ended in is gone or was moved before this one.
        last = j < i ? this.frame(i, clip.out_sec) : this.frame(j, end.at);
      } else last = start.at < clip.out_sec ? first + this.frames(end - Math.max(0, clip.in_sec - start.at)) : first;
      last = Math.min(last, this.total);
      const time = (n: number) => (n * this.fps[1]) / this.fps[0];
      if (last <= first) return [];
      const before = Math.min(this.frames(insert.enter?.duration ?? 0), first);
      const after = Math.min(this.frames(insert.leave?.duration ?? 0), this.total - last);
      return [{
        insert, firstFrame: first, frames: last - first, start: time(first), end: time(last),
        fps: this.fps, before, after, from: time(first - before), to: time(last + after),
      }];
    });
  }

  effects(list: Effect[]): { effect: Effect; start: number }[] {
    return list.flatMap((effect) => {
      const p = this.placed[this.where.get(effect.at.clip) ?? -1];
      if (!p || effect.at.at < p.clip.in_sec || effect.at.at > p.clip.out_sec) return [];
      return [{ effect, start: p.start + effect.at.at - p.clip.in_sec - effect.lead }];
    });
  }

  /** A moment whose clip is gone is the start or the end of all. */
  tracks(list: Track[]): Heard[] {
    const total = (this.total * this.fps[1]) / this.fps[0];
    const time = (at: Pin | number | null | undefined, otherwise: number): number => {
      if (typeof at === "number") return at;
      const i = at ? this.where.get(at.clip) : undefined;
      return at && i !== undefined ? (this.frame(i, at.at) * this.fps[1]) / this.fps[0] : otherwise;
    };
    return list.flatMap((track) => {
      const start = time(track.start, 0);
      let end = Math.min(time(track.end, total), total);
      if (!track.loop && track.duration != null) end = Math.min(end, start + track.duration - (track.in_sec ?? 0));
      return end > start ? [{ track, start, end }] : [];
    });
  }
}

/** The inserts in the order they are laid over each other. Of one that is partly cut away, the rest is shown. */
export const placeInserts = (placed: Placed[], fps: Fps, inserts: Insert[]): Shown[] => new Pins(placed, fps).inserts(inserts);
/** The effects that are heard, and when they start. That can be before the output does. */
export const placeEffects = (placed: Placed[], fps: Fps, effects: Effect[]) => new Pins(placed, fps).effects(effects);

export const placeTracks = (placed: Placed[], fps: Fps, tracks: Track[]): Heard[] => new Pins(placed, fps).tracks(tracks);

export type Span = [start: number, end: number];

/** When somebody speaks in an output: in its clips, and in the sound under it that is a voice. `spoken` gives that
 * for a file. */
export function voices(placed: Placed[], heard: Heard[], sources: Source[], sourceVolume: number, spoken: (file: string) => Span[]): Span[] {
  const out: Span[] = [];
  const add = (file: string, start: number, end: number, shift: number) => {
    for (const [from, to] of spoken(file)) {
      const [a, b] = [Math.max(from, start), Math.min(to, end)];
      if (b - a > 0.02) out.push([a + shift, b + shift]);
    }
  };
  for (const p of placed) {
    const { clip } = p;
    const source = sources.find((s) => s.media_id === clip.media_id);
    if (clip.volume === 0) continue;
    if (sourceVolume * (source?.volume ?? 1) > 0) add(clip.media_id, clip.in_sec, clip.out_sec, p.start - clip.in_sec);
    for (const t of source?.linked_tracks ?? []) {
      if (t.volume > 0 && !t.muted) add(t.id, clip.in_sec + t.offset, clip.out_sec + t.offset, p.start - clip.in_sec - t.offset);
    }
  }
  for (const { track: t, start, end } of heard) {
    const from = t.in_sec ?? 0;
    if (t.role === "voice" && t.volume > 0 && !t.muted) add(t.id, from, from + end - start, start - from);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Music is down when the first word starts, and takes its time to come back. The same as backend/app/sound.py. */
const DOWN = 0.3;
const HOLD = 0.4;
const UP = 0.9;

export type Corner = [time: number, dB: number];

/** The gain of music under a voice: corners of a line, straight between them, flat outside of them. */
export function ducking(voice: Span[], depth: number): Corner[] {
  const corners: Corner[] = [];
  let end = -Infinity;
  for (const [a, b] of voice) {
    if (corners.length && a <= end) {
      end = Math.max(end, b + HOLD);
      continue;
    }
    const gap = a - end;
    if (corners.length && gap < DOWN + UP) {
      // It does not get all the way up before the next words.
      corners.push([end, -depth], [end + (gap * UP) / (DOWN + UP), -depth * (1 - gap / (DOWN + UP))], [a, -depth]);
    } else {
      if (corners.length) corners.push([end, -depth], [end + UP, 0]);
      corners.push([a - DOWN, 0], [a, -depth]);
    }
    end = b + HOLD;
  }
  return corners.length ? [...corners, [end, -depth], [end + UP, 0]] : [];
}

/** Both fades, shortened when there is no room for them. */
export function faded(length: number, fadeIn: number, fadeOut: number): [number, number] {
  const both = fadeIn + fadeOut;
  const k = both > 0 ? Math.min(1, length / both) : 1;
  return [fadeIn * k, fadeOut * k];
}

/** Where an insert lands in the target. */
export function laid(src: [number, number], target: [number, number], mode: "fill" | "fit", x: number, y: number, size: number): Rect {
  const [sw, sh] = src;
  const [tw, th] = target;
  const scale = (mode === "fill" ? Math.max : Math.min)(tw / sw, th / sh) * size;
  const w = sw * scale;
  const h = sh * scale;
  return [((tw - w) * x) / 100, ((th - h) * y) / 100, w, h];
}

// ---------- not shared with the server ----------

const TARGETS: Record<string, [number, number]> = {
  "9:16": [1080, 1920], "16:9": [1920, 1080], "1:1": [1080, 1080], "4:5": [1080, 1350],
};
const ANCHORS: Record<string, [number, number]> = { left: [0, 50], right: [100, 50], top: [50, 0], bottom: [50, 100] };

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function targetSize(canvas: CanvasConfig, first: Media | undefined): [number, number] {
  const hasPicture = first && !first.is_audio_only && first.width > 0;
  if (canvas.mode === "custom" && hasPicture) {
    return [even((first.width * canvas.custom.w_pct) / 100), even((first.height * canvas.custom.h_pct) / 100)];
  }
  if (canvas.preset === "source") return hasPicture ? [even(first.width), even(first.height)] : TARGETS["9:16"];
  return TARGETS[canvas.preset];
}

/** The frame a clip has, or the one that follows from the canvas when it has none:
 * a wide picture is cropped and a narrow one gets bars. */
export function frameOf(canvas: CanvasConfig, clip: Clip, media: Media | undefined, target: [number, number]): Frame {
  if (clip.frame) return clip.frame;
  if (canvas.mode === "custom" || !media || media.width * target[1] <= media.height * target[0]) {
    return { mode: "fit", x: 50, y: 50, zoom: 1 };
  }
  const [x, y] = ANCHORS[canvas.crop_anchor] ?? [50, 50];
  return { mode: "fill", x, y, zoom: 1 };
}

export type Picture = { rect: Rect; clip: Rect | null };

/** Where the picture of a clip goes in the target, and which part of it is seen (custom crop). */
export function pictureOf(canvas: CanvasConfig, clip: Clip, media: Media, target: [number, number]): Picture {
  const f = frameOf(canvas, clip, media, target);
  const { width: w, height: h } = media;
  if (canvas.mode !== "custom" || clip.frame) {
    return { rect: framed([w, h], target, f.mode, f.x, f.y, f.zoom), clip: null };
  }
  const c = canvas.custom;
  const crop: [number, number] = [(w * c.w_pct) / 100, (h * c.h_pct) / 100];
  const [left, top, cw] = framed(crop, target, "fit", 50, 50, 1);
  const k = cw / crop[0];
  return {
    rect: [left - (w * c.x_pct * k) / 100, top - (h * c.y_pct * k) / 100, w * k, h * k],
    clip: [c.x_pct, c.y_pct, c.w_pct, c.h_pct],
  };
}

export function outputFps(clips: Clip[], media: Record<string, Media>): Fps {
  let best: Fps | null = null;
  for (const c of clips) {
    const m = media[c.media_id];
    if (m?.is_audio_only) continue;
    const fps = m?.fps ?? [30, 1];
    if (!best || fps[0] / fps[1] > best[0] / best[1]) best = fps;
  }
  return best ?? [30, 1];
}

/** Clips of an output as they play: a looped one comes again until its track ends. */
export function placeOutput(output: Output, media: Record<string, Media>): Placed[] {
  const placed = place(output.clips, outputFps(output.clips, media));
  const length = output.tracks[0]?.duration ?? 0;
  if (!output.loop || placed.length !== 1 || length <= 0) return placed;
  const one = placed[0];
  const out: Placed[] = [];
  for (let start = 0; start < length - 1e-3 && out.length < 2000; start += one.end) {
    const end = Math.min(start + one.end, length);
    out.push({ ...one, clip: { ...one.clip, out_sec: one.clip.in_sec + end - start }, start, end });
  }
  return out;
}

export const durationOf = (placed: Placed[]) => placed[placed.length - 1]?.end ?? 0;

export function clipAt(placed: Placed[], t: number): number {
  const i = placed.findIndex((p) => t < p.end - 1e-6);
  return i < 0 ? placed.length - 1 : i;
}

const eased = (curve: Move["curve"], x: number): number => {
  const p = Math.min(Math.max(x, 0), 1);
  if (curve === "smooth") return p * p * p * (p * (6 * p - 15) + 10);
  return curve === "out" ? 1 - (1 - p) ** 3 : p;
};

export const movesOf = (clip: Clip): Move[] => [...clip.moves].sort((a, b) => a.at - b.at);

/** How long a move of a clip takes. */
export function lengthOf(clip: Clip, m: Move): number {
  if (m.duration !== "next") return m.duration;
  const moves = movesOf(clip);
  const after = moves[moves.indexOf(m) + 1];
  return Math.max(0, (after ? Math.min(after.at, clip.out_sec) : clip.out_sec) - m.at);
}

/** A move on the timeline of the output. */
export type PlacedMove = { clip: Clip; move: Move; start: number; end: number };

/** The moves that begin in what is seen of the clips. */
export const placeMoves = (placed: Placed[]): PlacedMove[] => placed.flatMap((p) =>
  movesOf(p.clip).filter((m) => m.at >= p.clip.in_sec - 1e-3 && m.at < p.clip.out_sec).map((move) => {
    const start = p.start + move.at - p.clip.in_sec;
    return { clip: p.clip, move, start, end: Math.min(p.end, start + lengthOf(p.clip, move)) };
  }));

/** Where the picture of a clip lies at a time of its source; `rectOf` says it for a frame that stands still. */
export function camera(clip: Clip, rectOf: (f: Frame | null) => Rect): (t: number) => Rect {
  const stages: { at: number; long: number; from: Rect; to: Rect; curve: Move["curve"] }[] = [];
  const base = rectOf(clip.frame);
  const at = (t: number): Rect => {
    for (let i = stages.length - 1; i >= 0; i--) {
      const s = stages[i];
      if (t < s.at - 1e-6) continue;
      const k = s.long > 0 ? eased(s.curve, (t - s.at) / s.long) : 1;
      return s.from.map((v, n) => v + (s.to[n] - v) * k) as Rect;
    }
    return base;
  };
  for (const m of movesOf(clip)) stages.push({ at: m.at, long: lengthOf(clip, m), from: at(m.at), to: rectOf(m.frame), curve: m.curve });
  return at;
}

/** The move the frame of a clip is in, or is left by, at a time of its source. None: it is the clip's own frame. */
export const moveAt = (clip: Clip, t: number): Move | undefined => movesOf(clip).filter((m) => m.at <= t + 1e-6).pop();

/** An insert that rests at `rect`, in frame `n` of the output: where it is, how opaque it is, and how much of the
 * clips its backdrop hides. */
export function pose(s: Shown, rect: Rect, target: [number, number], n: number): { rect: Rect; shade: number; back: number } {
  let [left, top, w, h] = rect;
  let [shade, back] = [1, 1];
  const { enter, leave, push } = s.insert;
  const around = (k: number) => {
    [left, top, w, h] = [left + (w * (1 - k)) / 2, top + (h * (1 - k)) / 2, w * k, h * k];
  };
  for (const [motion, gone] of [[enter, s.firstFrame - n], [leave, n - (s.firstFrame + s.frames - 1)]] as const) {
    if (!motion || gone <= 0) continue;
    const p = Math.max(0, 1 - gone / (round((motion.duration * s.fps[0]) / s.fps[1]) + 1));
    const there = eased("out", p);
    if (motion.kind === "fly") {
      if (motion.side === "left" || motion.side === "right") left += (1 - there) * (motion.side === "right" ? target[0] - left : -left - w);
      else top += (1 - there) * (motion.side === "bottom" ? target[1] - top : -top - h);
    } else if (motion.kind === "zoom") {
      around(0.6 + 0.4 * there);
      shade *= there;
    } else shade *= p;
    back *= motion.kind === "fade" ? p : there;
  }
  if (push) around(1 + (push * (n - s.firstFrame + s.before)) / Math.max(1, s.before + s.frames + s.after - 1));
  return { rect: [left, top, w, h], shade, back };
}

/** The frame of the output that is seen at a time. */
export const frameNumber = (s: Shown, t: number): number => Math.floor((t * s.fps[0]) / s.fps[1] + 1e-3);

/** The moment of a clip that is at `t`. On a cut, an end belongs to the clip before it. */
export function pinAt(placed: Placed[], t: number, ends = false): Pin {
  const i = ends ? placed.findIndex((p) => t <= p.end + 1e-6) : clipAt(placed, Math.max(0, t));
  const p = placed[i < 0 ? placed.length - 1 : i];
  return { clip: p.clip.id, at: sourceTime(p, t) };
}

export function sourceTime(p: Placed, t: number): number {
  return Math.min(Math.max(p.clip.in_sec + t - p.start, p.clip.in_sec), p.clip.out_sec);
}

/** The transcript a media file shows its captions from. */
export function transcriptOf(project: Project, transcripts: Record<string, Segment[]>, mediaId: string): Segment[] {
  const track = project.sources.find((s) => s.media_id === mediaId)?.caption_track ?? "source";
  return (track === "source" ? transcripts[mediaId] : project.track_segments[track]) ?? [];
}

export function outputCaptions(
  project: Project, output: Output, transcripts: Record<string, Segment[]>, placed: Placed[], media: Record<string, Media | null>,
): ShownSegment[] {
  if (output.captions.track === "clips") return captions(placed, (id) => transcriptOf(project, transcripts, id));
  const words = project.track_segments[output.captions.track] ?? [];
  if (!output.tracks.some((t) => t.id === output.captions.track)) return words.map((s, index) => ({ ...s, clip: "", index, moved: 0 }));
  return trackCaptions(placeTracks(placed, outputFps(output.clips, media as Record<string, Media>), output.tracks), output.captions.track, words);
}

const plain = (t: Track): boolean => !t.start && t.end == null && !t.in_sec && !t.loop && !t.fade_in && !t.fade_out && !t.duck;

/** Captions of a sound under the output: its words, where it is heard. Of one that begins again, the first round. */
export function trackCaptions(heard: Heard[], track: string, segments: Segment[]): ShownSegment[] {
  const pieces = heard.filter((h) => h.track.id === track);
  if (pieces.some((h) => plain(h.track))) return segments.map((s, index) => ({ ...s, clip: "", index, moved: 0 }));
  return pieces.flatMap(({ track: t, start, end }) => {
    const first = t.in_sec ?? 0;
    const last = first + end - start;
    const moved = start - first;
    const at = (x: number) => Math.min(Math.max(x, first), last) + moved;
    return segments.flatMap((s, index): ShownSegment[] => {
      const words = (s.words ?? []).filter((w) => w.end > first && w.start < last).map((w) => ({ ...w, start: at(w.start), end: at(w.end) }));
      if (s.end <= first || s.start >= last || (s.words?.length && !words.length)) return [];
      return [{ start: at(s.start), end: at(s.end), text: words.length ? words.map((w) => w.text).join(" ").trim() : s.text, words, clip: "", index, moved }];
    });
  }).sort((a, b) => a.start - b.start);
}

export const fitOf = (sources: Source[], clip: Clip): Fit | null => clip.fit ?? sources.find((s) => s.media_id === clip.media_id)?.fit ?? null;

/** Where a fitted picture lies when what stands for the whole of it lies at `rect`. */
export function fitted(rect: Rect, fit: Fit): Rect {
  const [x, y, w, h] = region(fit);
  return [rect[0] - (x / w) * rect[2], rect[1] - (y / h) * rect[3], rect[2] / w, rect[3] / h];
}

/** Where the picture of a clip lies at a time of its source, and where it lies at rest. */
export function pictureAt(
  canvas: CanvasConfig, clip: Clip, media: Media, target: [number, number], t: number, fit: Fit | null = null,
): Picture & { rest: Rect } {
  const still = pictureOf(canvas, clip, media, target);
  const now: Picture = clip.moves.length
    ? { rect: camera(clip, (frame) => pictureOf(canvas, { ...clip, frame }, media, target).rect)(t), clip: null } : still;
  if (!fit) return { ...now, rest: still.rect };
  const [x, y, w, h] = region(fit);
  const [cx, cy, cw, ch] = now.clip ?? [0, 0, 100, 100];
  return { rect: fitted(now.rect, fit), rest: fitted(still.rect, fit), clip: [x * 100 + cx * w, y * 100 + cy * h, cw * w, ch * h] };
}
