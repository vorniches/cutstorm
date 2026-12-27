import type { CanvasConfig, Position, Segment, Size, Style } from "../captions/types";

/** The same shapes as in backend/app/projects.py. */

export type Track = {
  id: string; name: string | null; duration: number | null; volume: number;
  /** Only for linked tracks: a time of the video plus this is the same moment of the track. */
  offset: number;
  /** Tells it from others made of the same file. Without one, the file does: `keyOf` of ops.ts. */
  key?: string | null;
  /** Not heard, neither here nor in the export. It keeps its volume. */
  muted?: boolean;
  /** Of a cleaned voice: the track it was made from, or "source" for the sound of the video. */
  raw?: string | null;
  /** The rest is only for sound under a whole output. Music steps back under a voice; clips always are one. */
  role?: "voice" | "music" | null;
  /** When it is heard: a moment of a clip, or seconds of the output. No end: as long as there is sound. */
  start?: Pin | number;
  end?: Pin | number | null;
  /** Where in the file it begins, and whether it begins again when the file is over. */
  in_sec?: number;
  loop?: boolean;
  fade_in?: number;
  fade_out?: number;
  /** By how many dB it steps back while somebody speaks. */
  duck?: number;
};

/** How a recording is shifted (in widths and heights) and enlarged around its middle, to lie where another picture did.
 * The frame and its moves come on top of it. */
export type Fit = { x: number; y: number; scale: number };

/** Where something was before its word went missing. */
export type Was = { media_id: string; at: number };

export type Source = {
  media_id: string;
  name: string | null;
  /** Sound recorded for this video: cut together with the picture. */
  linked_tracks: Track[];
  /** "source" or the id of a linked track. */
  caption_track: string;
  /** Of the file's own sound. 0 when a separate microphone replaces it. */
  volume: number;
  /** Of everything cut from this file, unless a clip has its own. */
  fit?: Fit | null;
};

/** How a clip sits in the canvas; x and y (0..100) say which part stays visible. */
export type Frame = { mode: "fill" | "fit"; x: number; y: number; zoom: number };

/** A move of the frame, from wherever it is at that moment. */
export type Move = {
  id: string;
  /** When it begins, as a time in the source. */
  at: number;
  /** In seconds; 0 is a jump. "next": until the next move begins, or the clip ends. */
  duration: number | "next";
  /** Where it arrives. */
  frame: Frame;
  curve: "smooth" | "out" | "linear";
  check: boolean;
  was?: Was | null;
};

/** Another recording that can stand in the place of a clip. */
export type Take = { media_id: string; in_sec: number; out_sec: number; fit?: Fit | null };

export type Clip = {
  id: string;
  media_id: string;
  in_sec: number;
  out_sec: number;
  volume: number;
  frame: Frame | null;
  /** What the frame does from there on. Moves before `in_sec` have already happened. */
  moves: Move[];
  /** The other takes; the one in use is the clip itself. */
  takes: Take[];
  /** In the place of the one its source has. */
  fit?: Fit | null;
  /** What should be said here, spelled as it should be. */
  line?: string | null;
};

export type Captions = {
  enabled: boolean;
  /** "clips", or the id of one of the output's tracks. */
  track: string;
  style: Style;
  position: Position;
  size: Size;
};

/** A moment of a clip as a time in its source, so cutting around it does not move it. */
export type Pin = {
  clip: string; at: number;
  /** Set while its place is a guess: there it goes back to when the old take returns. */
  was?: Was | null;
};

/** How an insert comes into the picture or leaves it. */
export type Motion = { kind: "fade" | "fly" | "zoom"; duration: number; side: "left" | "right" | "top" | "bottom" };

/** A picture or a video over the clips. */
export type Insert = {
  id: string;
  media_id: string;
  name: string | null;
  start: Pin;
  /** A moment too, or when the next insert starts, or a number of seconds. */
  end: Pin | "next" | number;
  /** Where a video starts to play, and how loud it is. */
  in_sec: number;
  volume: number;
  /** `size` 1 fills the frame or fits into it; x and y (0..100) share out the room that is left. */
  mode: "fill" | "fit";
  size: number;
  x: number;
  y: number;
  /** The clips are not seen around it. */
  backdrop: boolean;
  /** It has arrived at `start` and begins to leave at `end`: the motions lie outside of the two. */
  enter: Motion | null;
  leave: Motion | null;
  /** By how much it grows while it is seen. */
  push: number;
  /** Its word was missing in a new take: somebody should look where it is now. */
  check: boolean;
};

/** A short sound at a moment of a clip. */
export type Effect = {
  id: string; track_id: string; name: string | null; duration: number | null; volume: number; at: Pin;
  /** It starts this much earlier, so that its hit falls on the moment. */
  lead: number;
  check: boolean;
};

export type Output = {
  id: string;
  name: string;
  clips: Clip[];
  canvas: CanvasConfig;
  captions: Captions;
  tracks: Track[];
  source_volume: number;
  source_muted?: boolean;
  loop: boolean;
  even_volume: boolean;
  inserts: Insert[];
  effects: Effect[];
  /** Bring the finished sound to this loudness, in LUFS. */
  loudness?: number | null;
};

export type Project = {
  version: 2;
  id: string;
  name: string;
  revision: number;
  updated_at: number;
  save_id?: string | null;
  preset: string | null;
  sources: Source[];
  outputs: Output[];
  track_segments: Record<string, Segment[]>;
};

export type Media = {
  id: string;
  name: string | null;
  duration: number;
  width: number;
  height: number;
  is_audio_only: boolean;
  has_audio: boolean;
  fps: [number, number] | null;
  light: boolean;
  language: string | null;
  status: "pending" | "done" | "cancelled" | "error" | "stale" | null;
  percent: number | null;
  error: string | null;
  /** Whether somebody speaks in it. Null while nobody has listened to all of it. */
  speech?: "found" | "none_found" | null;
  segments: Segment[];
  /** Only for files drawn from a page. */
  live?: Live | null;
  /** Not a video: it has no length and is only shown over clips. */
  picture?: boolean;
  /** Parts of it can be seen through. */
  alpha?: boolean;
};

export type LiveSetting = {
  id: string; type: string; label?: string; value?: unknown; options?: string[]; min?: number; max?: number; step?: number;
};

/** What a file was drawn from. `words` is the same for files that say the same at the same times. */
export type Live = { page: string; values: Record<string, unknown>; settings: LiveSetting[]; words?: string };

export type ExportFormat = "mp4" | "gif";
export type GifQuality = "low" | "medium" | "high";

export type ExportRecord = {
  id: string;
  project_id: string;
  name: string;
  format: ExportFormat;
  state: "queued" | "running" | "done" | "error" | "cancelled";
  percent: number;
  error: string | null;
  /** What it is busy with, when that is not the video itself. */
  stage?: string | null;
  bytes?: number;
  queued_at?: number;
  stale?: boolean;
};

/** What the first video of a new project looks like. */
export type Look = Pick<Output, "canvas" | "captions">;

/** Choices that every project and every device shares. */
export type Settings = {
  export: { format: ExportFormat; gif_quality: GifQuality };
  look: Look | null;
  pauses: { threshold_sec: number; padding_sec: number };
  /** The mark on every export. */
  watermark: boolean;
};

/** 16 hex characters. `crypto.randomUUID` is missing on plain HTTP. */
export function newId(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
