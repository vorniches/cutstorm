/** The same as backend/app/timeline.py, for the preview. Both are tested against
 * backend/tests/cases/timeline_cases.json. */
import type { CanvasConfig, Segment, Word } from "../captions/types";
import type { Clip, Effect, Frame, Insert, Media, Output, Pin, Project } from "./types";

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

export type ShownSegment = Segment & { clip: string; index: number };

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

/** An insert on the timeline of the output. */
export type Shown = { insert: Insert; firstFrame: number; frames: number; start: number; end: number };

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
      return last > first ? [{ insert, firstFrame: first, frames: last - first, start: time(first), end: time(last) }] : [];
    });
  }

  effects(list: Effect[]): { effect: Effect; start: number }[] {
    return list.flatMap((effect) => {
      const p = this.placed[this.where.get(effect.at.clip) ?? -1];
      if (!p || effect.at.at < p.clip.in_sec || effect.at.at > p.clip.out_sec) return [];
      return [{ effect, start: p.start + effect.at.at - p.clip.in_sec - effect.lead }];
    });
  }
}

/** The inserts in the order they are laid over each other. Of one that is partly cut away, the rest is shown. */
export const placeInserts = (placed: Placed[], fps: Fps, inserts: Insert[]): Shown[] => new Pins(placed, fps).inserts(inserts);
/** The effects that are heard, and when they start. That can be before the output does. */
export const placeEffects = (placed: Placed[], fps: Fps, effects: Effect[]) => new Pins(placed, fps).effects(effects);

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
  project: Project, output: Output, transcripts: Record<string, Segment[]>, placed: Placed[],
): ShownSegment[] {
  if (output.captions.track === "clips") return captions(placed, (id) => transcriptOf(project, transcripts, id));
  return (project.track_segments[output.captions.track] ?? []).map((s, index) => ({ ...s, clip: "", index }));
}
