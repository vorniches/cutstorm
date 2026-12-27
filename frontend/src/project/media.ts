/** Media files of the open project: uploads, transcription, what to play. */
import { create } from "zustand";
import { addSource, changeOutput, newClip, removeSource, volumeFor } from "./ops";
import { ApiError, call, deleteProject, getLoudness, getMedia, listen, type UploadState } from "./api";
import { amend, edit, receiveMedia, replaceMedia, report, set, useEditor } from "./store";
import { closeProject } from "./save";
import type { Media } from "./types";

const PART = 4 * 1024 * 1024;

export type Upload = {
  id: string;
  name: string;
  size: number;
  received: number;
  file: File | null;
  /** "lost": the page was reloaded and the file has to be chosen again. */
  state: "waiting" | "sending" | "lost" | "done";
};

export const useUploads = create<Record<string, Upload>>(() => ({}));
const patch = (id: string, change: Partial<Upload>) =>
  useUploads.setState((s) => (s[id] ? { [id]: { ...s[id], ...change } } : s));

/** Files this page has at hand play from there. */
const local = new Map<string, string>();
let onPhone = false;
export const setOnPhone = (v: boolean) => (onPhone = v);
export const isPhone = () => onPhone;

/** Safari shows transparency in HEVC only, and the small copy is that. Every browser on an iPhone is Safari. */
export const safari = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Android/.test(navigator.userAgent);
const wantsLight = (m: Media) => !m.picture && !m.is_audio_only && (m.alpha ? safari : onPhone);

export function mediaUrl(m: Media): string {
  return local.get(m.id) ?? (wantsLight(m) && m.light ? `/api/media/${m.id}/light` : `/api/video/${m.id}`);
}

// ---------- settings of recognition ----------

export type Speech = { on: boolean; language: string; model: string };
const SPEECH = "cutstorm-speech";
export function speechSettings(): Speech {
  try {
    return { on: true, language: "auto", model: "large-v3", ...JSON.parse(localStorage.getItem(SPEECH) ?? "{}") };
  } catch {
    return { on: true, language: "auto", model: "large-v3" };
  }
}
export const keepSpeechSettings = (s: Speech) => localStorage.setItem(SPEECH, JSON.stringify(s));

// ---------- uploads ----------

/** What the browser can tell about a file without the server; null when it cannot play it. */
function look(file: File, id: string): Promise<Media | null> {
  return new Promise((resolve) => {
    const el = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (m: Media | null) => {
      clearTimeout(timer);
      el.removeAttribute("src");
      el.load();
      if (m) local.set(id, url);
      else URL.revokeObjectURL(url);
      resolve(m);
    };
    const timer = setTimeout(() => done(null), 6000);
    el.preload = "metadata";
    el.muted = true;
    el.playsInline = true;
    el.onerror = () => done(null);
    el.onloadedmetadata = () => {
      if (!Number.isFinite(el.duration) || el.duration <= 0) return done(null);
      // Sound without a picture we can show may still be a video for the server.
      if (!el.videoWidth && !file.type.startsWith("audio/")) return done(null);
      done({
        id, name: file.name, duration: el.duration, width: el.videoWidth, height: el.videoHeight,
        is_audio_only: !el.videoWidth, has_audio: true, fps: null, light: false, language: null, status: null,
        percent: null, error: null, segments: [],
      });
    };
    el.src = url;
  });
}

export type Taken = { id: string; name: string; media: Media | null };

/** Start uploading files. They can be edited at once if the browser can play them. */
export async function take(files: File[]): Promise<Taken[]> {
  const speech = speechSettings();
  const out: Taken[] = [];
  for (const file of files) {
    const { id } = await call<UploadState>("/api/uploads", "POST", {
      name: file.name, size: file.size, transcribe: speech.on, language: speech.language, model: speech.model,
    });
    useUploads.setState({ [id]: { id, name: file.name, size: file.size, received: 0, file, state: "waiting" } });
    out.push({ id, name: file.name, media: await look(file, id) });
  }
  return out;
}

let sending = false;

export async function sendUploads(): Promise<void> {
  if (sending) return;
  sending = true;
  try {
    for (;;) {
      const next = Object.values(useUploads.getState()).find((u) => u.state === "waiting" && u.file);
      if (!next) return;
      patch(next.id, { state: "sending" });
      try {
        await finish(next.id, await sendFile(next.id, next.file!));
      } catch (err) {
        patch(next.id, { state: "lost", file: null });
        // Not a video: choosing it again would not help.
        if (err instanceof ApiError && (err.status === 415 || err.status === 422)) await dropSource(next.id);
        report(err);
      }
    }
  } finally {
    sending = false;
  }
}

async function dropSource(id: string): Promise<void> {
  const { [id]: _gone, ...rest } = useUploads.getState();
  useUploads.setState(rest, true);
  const { project } = useEditor.getState();
  if (!project?.sources.some((s) => s.media_id === id)) return;
  if (project.sources.length === 1) {
    await closeProject();
    await deleteProject(project.id).catch(() => {});
    set({ project: null, view: "home", panel: null });
    history.replaceState(null, "", "/");
    return;
  }
  edit((p) => removeSource(p, id));
  const left = useEditor.getState().project!.sources[0].media_id;
  if (useEditor.getState().sourceId === id) set({ sourceId: left });
}

async function sendFile(id: string, file: File): Promise<string> {
  let at = (await steady(() => call<UploadState>(`/api/uploads/${id}`))).received;
  for (;;) {
    let now: UploadState;
    try {
      now = await call<UploadState>(`/api/uploads/${id}?offset=${at}`, "PUT", file.slice(at, at + PART));
    } catch (err) {
      if (err instanceof ApiError && err.status < 500 && err.status !== 409) throw err;
      // The connection broke, or a part arrived whose answer did not: ask how much is there.
      await new Promise((r) => setTimeout(r, 1000));
      now = await steady(() => call<UploadState>(`/api/uploads/${id}`));
    }
    at = now.received;
    patch(id, { received: at });
    if (now.media_id) return now.media_id;
  }
}

/** Bring a video to the server without putting it among the sources of the project. */
export async function uploadVideo(file: File): Promise<Media> {
  const { id } = await call<UploadState>("/api/uploads", "POST", { name: file.name, size: file.size, transcribe: false });
  return getMedia(await sendFile(id, file));
}

/** Repeat until the server is reachable. */
async function steady<T>(ask: () => Promise<T>): Promise<T> {
  for (let wait = 1000; ; wait = Math.min(wait * 1.5, 8000)) {
    try {
      return await ask();
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

async function finish(uploadId: string, mediaId: string): Promise<void> {
  const media = await steady(() => getMedia(mediaId));
  const url = local.get(uploadId);
  if (url) local.set(mediaId, url);
  arrive(uploadId, media);
  patch(uploadId, { state: "done", received: useUploads.getState()[uploadId]?.size, file: null });
}

/** Files the browser could not open have no length until the server has them.
 * Then they are added to the end of this output. */
export const placeLater = new Map<string, string>();

/** A file is on the server: put it in the place of its upload. */
function arrive(uploadId: string, media: Media): void {
  const { project } = useEditor.getState();
  if (!project?.sources.some((s) => s.media_id === uploadId)) return;
  const unseen = !useEditor.getState().media[uploadId];
  replaceMedia(uploadId, media);
  const into = placeLater.get(uploadId);
  if (unseen && into) {
    amend((s) => ({
      ...s,
      project: s.project && changeOutput(s.project, into, (o) => ({ ...o, clips: [...o.clips, newClip(media.id, 0, media.duration)] })),
    }));
  }
  watchMedia();
  void evenOutNew(media.id);
}

export async function chooseAgain(uploadId: string, file: File): Promise<void> {
  const u = useUploads.getState()[uploadId];
  if (u && u.size !== file.size) return report("This is another file. Choose the one that was being uploaded.");
  patch(uploadId, { file, state: "waiting" });
  const media = await look(file, uploadId);
  if (media) set({ media: { ...useEditor.getState().media, [uploadId]: media } });
  void sendUploads();
}

export async function addFiles(files: File[]): Promise<Taken[]> {
  const taken = await take(files);
  const media = Object.fromEntries(taken.map((t) => [t.id, t.media]));
  set({ media: { ...useEditor.getState().media, ...media } });
  amend((s) => ({ ...s, project: s.project && taken.reduce((p, t) => addSource(p, t.id, t.name), s.project) }));
  void sendUploads();
  return taken;
}

/** Give the clips of a file the volume of the others, where that is switched on. */
export async function evenOutNew(mediaId: string): Promise<void> {
  const uses = () => useEditor.getState().project?.outputs.some((o) => o.even_volume && o.clips.some((c) => c.media_id === mediaId));
  if (!uses()) return;
  const volume = volumeFor(await getLoudness(mediaId).catch(() => null));
  amend((s) => ({
    ...s,
    project: s.project && {
      ...s.project,
      outputs: s.project.outputs.map((o) => (o.even_volume
        ? { ...o, clips: o.clips.map((c) => (c.media_id === mediaId && c.volume === 1 ? { ...c, volume } : c)) } : o)),
    },
  }));
}

// ---------- following the server ----------

const followed = new Map<string, () => void>();
let polling: ReturnType<typeof setTimeout> | undefined;

/** Keep an eye on files that are missing, being transcribed, or have no small copy yet. */
export function watchMedia(): void {
  const { project, media } = useEditor.getState();
  const wanted = new Set<string>();
  let again = false;
  for (const { media_id: id, name } of project?.sources ?? []) {
    const m = media[id];
    const upload = useUploads.getState()[id];
    if (!m && !upload) void lookUp(id, name);
    if (m?.status === "pending") wanted.add(id);
    if (m && !upload && wantsLight(m) && !m.light) again = true;
  }
  const over = (project?.outputs ?? []).flatMap((o) => o.inserts.map((i) => i.media_id)).filter((id) => media[id]?.alpha && wantsLight(media[id]!));
  if (over.some((id) => !media[id]!.light)) again = true;
  for (const [id, stop] of followed) {
    if (!wanted.has(id)) {
      stop();
      followed.delete(id);
    }
  }
  for (const id of wanted) if (!followed.has(id)) followed.set(id, follow(id));
  clearTimeout(polling);
  if (again) {
    polling = setTimeout(async () => {
      for (const id of new Set([...(useEditor.getState().project?.sources ?? []).map((s) => s.media_id), ...over])) {
        const m = useEditor.getState().media[id];
        if (m && !m.light && wantsLight(m) && !useUploads.getState()[m.id]) await refreshLight(m.id);
      }
      watchMedia();
    }, 4000);
  }
}

async function refreshLight(id: string): Promise<void> {
  const ready = await fetch(`/api/media/${id}/light`, { headers: { range: "bytes=0-0" } }).then((r) => r.ok).catch(() => false);
  const m = useEditor.getState().media[id];
  if (ready && m) set({ media: { ...useEditor.getState().media, [id]: { ...m, light: true } } });
}

/** A source that is no media file: an upload that finished without us, or did not finish. */
async function lookUp(id: string, name: string | null): Promise<void> {
  try {
    const u = await call<UploadState>(`/api/uploads/${id}`);
    if (u.media_id) arrive(id, await getMedia(u.media_id));
    else useUploads.setState({ [id]: { id, name: name ?? "Video", size: u.size, received: u.received, file: null, state: "lost" } });
  } catch {
    // Deleted from the server. The source shows that it is missing.
  }
}

function follow(id: string): () => void {
  const refresh = async () => {
    const m = await getMedia(id).catch(() => null);
    if (!m) return;
    receiveMedia(m);
    if (m.status !== "pending") watchMedia();
  };
  return listen(id, (msg) => {
    if (/_(done|cancelled|error)$/.test(msg.phase)) return void refresh();
    const m = useEditor.getState().media[id];
    if (!m) return;
    const segments = msg.phase === "segment" ? [...m.segments.slice(0, msg.index), msg.segment] : m.segments;
    receiveMedia({ ...m, percent: msg.percent ?? m.percent, segments });
  }, () => void refresh());
}
