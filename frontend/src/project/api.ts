import type { Segment, Word } from "../captions/types";
import type { ExportFormat, ExportRecord, GifQuality, Media, Project, Track } from "./types";

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly detail: unknown = null) {
    super(message);
  }
}

export async function call<T>(path: string, method = "GET", body?: unknown, more: RequestInit = {}): Promise<T> {
  const raw = body instanceof FormData || body instanceof Blob;
  const res = await fetch(path, {
    method,
    headers: body !== undefined && !raw ? { "content-type": "application/json" } : undefined,
    body: body === undefined ? undefined : raw ? (body as BodyInit) : JSON.stringify(body),
    ...more,
  });
  if (!res.ok) {
    const detail = await res.json().then((j) => j?.detail).catch(() => null);
    if (res.status === 401) window.dispatchEvent(new Event("cutstorm:unpaired"));
    throw new ApiError(res.status, typeof detail === "string" ? detail : `The server answered ${res.status}.`, detail);
  }
  return res.json();
}

export type ProjectSummary = {
  id: string; name: string; updated_at: number; cover: string | null; outputs: number; clips: number; duration: number;
};
export type UploadState = { id: string; received: number; size: number; media_id: string | null };
export type Phone = { id: string; name: string; paired_at: number; seen_at: number };

export const listProjects = () => call<ProjectSummary[]>("/api/projects");
export const getProject = (id: string) => call<{ project: Project; media: Record<string, Media | null> }>(`/api/projects/${id}`);
export const deleteProject = (id: string) => call(`/api/projects/${id}`, "DELETE");

export const getMedia = (id: string) => call<Media>(`/api/media/${id}`);
export const saveTranscript = (id: string, segments: Segment[]) => call(`/api/media/${id}/transcript`, "PUT", { segments });
export const transcribe = (id: string, language: string, model: string) =>
  call<{ started: boolean }>(`/api/media/${id}/transcribe`, "POST", { language, model });
export const cancelTranscribe = (id: string) => call(`/api/transcribe/${id}/cancel`, "POST");
export const getLoudness = (id: string) => call<{ loudness: number | null }>(`/api/media/${id}/loudness`).then((r) => r.loudness);
export const getSound = (id: string) => call<{ voice: [number, number][]; loudness: number | null }>(`/api/sound/${id}`);
/** Make a cleaner recording of a voice. */
export const cleanVoice = (id: string) => call<{ extra_audio_id: string; duration: number }>(`/api/sound/${id}/clean`, "POST");
export const speechOf = (id: string, body: {
  in_sec: number; out_sec: number; segments: Segment[]; threshold_sec: number; padding_sec: number;
}) => call<{ keep: [number, number][] }>(`/api/media/${id}/speech`, "POST", body).then((r) => r.keep);

export type Reading = { in_sec: number; out_sec: number; score: number; moments: { at: number; sure: boolean }[];
  /** Words that the text spells otherwise: when they were heard, and what to write there. */
  spelling: { start: number; end: number; words: Word[] }[];
};
/** Where a line is said in a recording: every reading of it, and where moments of the line are there. */
export const findReadings = (line: Word[], recording: Word[], moments: number[] = [], more: {
  /** What the line should say. */
  text?: string | null;
  /** The edges of the line, and the ones chosen in the recording. */
  edges?: [number, number]; into?: [number, number];
} = {}) => call<Reading[]>("/api/match", "POST", { line, recording, moments, ...more });
/** How a sound recorded apart from a video lies against it. */
export const findOffset = (id: string, track: string) => call<{ offset: number; sure: boolean }>(`/api/media/${id}/microphone`, "POST", { track });

export const importLink = (url: string, job: string) =>
  call<{ video_id: string }>(`/api/fetch-url?job_id=${job}`, "POST", { url, as_media: true }).then((r) => r.video_id);
export const cancelImport = (job: string) => call(`/api/fetch-url/${job}/cancel`, "POST");

export async function uploadTrack(file: File): Promise<Track> {
  const form = new FormData();
  form.append("file", file);
  const r = await call<{ extra_audio_id: string; duration: number; name: string }>("/api/extra-audio", "POST", form);
  return { id: r.extra_audio_id, name: r.name, duration: r.duration, volume: 1, offset: 0 };
}
export function uploadPicture(file: File): Promise<Media> {
  const form = new FormData();
  form.append("file", file);
  return call<Media>("/api/pictures", "POST", form);
}

/** When a sound is at its loudest. Of a long one nobody expects a hit. */
export async function hitOf(track: Track): Promise<number> {
  if (!track.duration || track.duration > 5) return 0;
  const { peaks } = await call<{ peaks: number[] }>(`/api/peaks/extra/${track.id}?bins=1000`);
  return (Math.max(0, peaks.indexOf(Math.max(...peaks))) / Math.max(1, peaks.length)) * track.duration;
}

export async function transcribeTrack(id: string, language: string, model: string): Promise<Segment[]> {
  const form = new FormData();
  form.append("extra_audio_id", id);
  form.append("language", language);
  form.append("model", model);
  return (await call<{ segments: Segment[] }>("/api/transcribe-extra", "POST", form)).segments;
}

export const startExports = (id: string, outputs: string[], format: ExportFormat, gif_quality: GifQuality) =>
  call<ExportRecord[]>(`/api/projects/${id}/exports`, "POST", { outputs, format, gif_quality });
export const listExports = (id: string) => call<ExportRecord[]>(`/api/exports?project_id=${id}`);
export const cancelExport = (output: string) => call(`/api/exports/${output}`, "DELETE");
export const downloadUrl = (project: string, output: string | null, format: ExportFormat) =>
  `/api/projects/${project}/download?format=${format}${output ? `&output=${output}` : ""}`;

export type Storage = { total_bytes: number; projects: number };
export const getStorage = () => call<Storage>("/api/storage");
export const sweepStorage = () => call("/api/storage/sweep-now", "POST");

/** Messages of one channel for as long as it is needed; `onOpen` also runs after
 * every reconnection, when something may have been missed. */
export function listen(channel: string, onMessage: (m: any) => void, onOpen: () => void = () => {}): () => void {
  let ws: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let wait = 500;
  const connect = () => {
    clearTimeout(timer);
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/progress/${channel}`);
    ws.onopen = () => {
      wait = 500;
      onOpen();
    };
    ws.onmessage = (e) => onMessage(JSON.parse(e.data));
    ws.onclose = (e) => {
      if (e.code === 4401) window.dispatchEvent(new Event("cutstorm:unpaired"));
      else if (!stopped) timer = setTimeout(connect, (wait = Math.min(wait * 2, 8000)));
    };
  };
  // A phone that was locked finds its sockets dead.
  const wake = () => {
    if (!document.hidden && ws && ws.readyState > WebSocket.OPEN && !stopped) {
      wait = 500;
      connect();
    }
  };
  document.addEventListener("visibilitychange", wake);
  connect();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wake);
    ws?.close();
  };
}
