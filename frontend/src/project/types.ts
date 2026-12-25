import type { CanvasConfig, Position, Segment, Size, Style } from "../captions/types";

/** The same shapes as in backend/app/projects.py. */

export type Track = {
  id: string; name: string | null; duration: number | null; volume: number;
  /** Only for linked tracks: a time of the video plus this is the same moment of the track. */
  offset: number;
};

export type Source = {
  media_id: string;
  name: string | null;
  /** Sound recorded for this video: cut together with the picture. */
  linked_tracks: Track[];
  /** "source" or the id of a linked track. */
  caption_track: string;
  /** Of the file's own sound. 0 when a separate microphone replaces it. */
  volume: number;
};

/** How a clip sits in the canvas; x and y (0..100) say which part stays visible. */
export type Frame = { mode: "fill" | "fit"; x: number; y: number; zoom: number };

/** Another recording that can stand in the place of a clip. */
export type Take = { media_id: string; in_sec: number; out_sec: number };

export type Clip = {
  id: string;
  media_id: string;
  in_sec: number;
  out_sec: number;
  volume: number;
  frame: Frame | null;
  /** The other takes; the one in use is the clip itself. */
  takes: Take[];
};

export type Captions = {
  enabled: boolean;
  /** "clips", or the id of one of the output's tracks. */
  track: string;
  style: Style;
  position: Position;
  size: Size;
};

export type Output = {
  id: string;
  name: string;
  clips: Clip[];
  canvas: CanvasConfig;
  captions: Captions;
  tracks: Track[];
  source_volume: number;
  loop: boolean;
  watermark: boolean;
  even_volume: boolean;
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
  segments: Segment[];
  /** Only for files drawn from a page. */
  live?: Live | null;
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
export type Look = Pick<Output, "canvas" | "captions" | "watermark">;

/** Choices that every project and every device shares. */
export type Settings = {
  export: { format: ExportFormat; gif_quality: GifQuality };
  look: Look | null;
  pauses: { threshold_sec: number; padding_sec: number };
};

/** 16 hex characters. `crypto.randomUUID` is missing on plain HTTP. */
export function newId(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
