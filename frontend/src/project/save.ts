/** Opening a project, saving it, and giving it to another device and back. */
import type { Segment } from "../captions/types";
import { ApiError, call, getProject, listen, saveTranscript } from "./api";
import { amending, load, notify, set, useEditor, type View } from "./store";
import { watchMedia } from "./media";
import { newId, type Media, type Project } from "./types";

const DELAY_MS = 600;
const RETRY_MS = 3000;
const UNSAVED = "cutstorm-unsaved-project";
// Browsers refuse larger bodies in requests that outlive the page.
const KEEPALIVE_MAX = 60_000;

type Unsaved = { project: Project; base: number; transcripts: Record<string, Segment[]> };

let revision = 0;
let changed = false;
let words = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<boolean> | null = null;
let quiet = false;
let leave: () => void = () => {};

/** One per tab: two tabs with one project are two editors too. */
const device = sessionStorage.getItem("cutstorm-device") ?? newId();
sessionStorage.setItem("cutstorm-device", device);
let deviceName = "computer";
export const setDeviceName = (name: string) => (deviceName = name);

const state = useEditor.getState;
const waiting = () => changed || words.size > 0;

useEditor.subscribe((s, prev) => {
  if (quiet || !s.project || s.project.id !== prev.project?.id || s.editedOn) return;
  if (s.project !== prev.project) changed = true;
  if (s.transcripts !== prev.transcripts && !amending.now) {
    for (const id of Object.keys(s.transcripts)) if (s.transcripts[id] !== prev.transcripts[id]) words.add(id);
  }
  if (waiting()) {
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), DELAY_MS);
  }
});

function snapshot(): Unsaved {
  const s = state();
  return {
    project: { ...s.project!, save_id: newId() }, base: revision,
    transcripts: Object.fromEntries([...words].map((id) => [id, s.transcripts[id] ?? []])),
  };
}

let sendingNow: (Unsaved & { of: Project }) | null = null;

async function send(): Promise<boolean> {
  const { project } = state();
  if (!project) return true;
  const sent = state();
  // The same save repeated carries the same id, so an answer lost on the way does no harm.
  if (!sendingNow || sendingNow.project.id !== project.id) sendingNow = { ...snapshot(), of: project };
  const now = sendingNow;
  const hadProject = changed;
  const hadWords = new Set(words);
  changed = false;
  words = new Set();
  set({ saving: "saving" });
  try {
    for (const id of hadWords) {
      await saveTranscript(id, sent.transcripts[id] ?? []);
      hadWords.delete(id);
    }
    if (hadProject) {
      revision = (await call<{ revision: number }>(`/api/projects/${project.id}`, "PUT", { base_revision: now.base, project: now.project })).revision;
    }
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      await keepAsCopy({ ...now, project: { ...state().project!, save_id: newId() } });
      return true;
    }
    changed ||= hadProject;
    hadWords.forEach((id) => words.add(id));
    if (err instanceof ApiError && err.status !== 401 && err.status < 500) {
      // Asking again will not help: tell, and wait for the next edit.
      sendingNow = null;
      set({ saving: "offline" });
      notify(`Your last change could not be saved: ${err.message}`);
      return false;
    }
    set({ saving: "offline" });
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), RETRY_MS);
    return false;
  }
  // A repeated save sends what the first one did; edits made since still have to go.
  if (hadProject && state().project !== now.of) changed = true;
  sendingNow = null;
  if (!waiting()) {
    localStorage.removeItem(UNSAVED);
    set({ saving: "saved" });
  }
  return true;
}

/** Save now. False when the server cannot be reached. */
export async function flush(): Promise<boolean> {
  clearTimeout(timer);
  while (running || waiting()) {
    if (!running) running = send().finally(() => (running = null));
    if (!(await running)) return false;
  }
  return true;
}

function asCopy(p: Project): Project {
  return { ...p, id: newId(), revision: 0, name: `${p.name} (copy from ${deviceName})`, outputs: p.outputs.map((o) => ({ ...o, id: newId() })) };
}

/** Somebody else changed the project meanwhile: nothing of theirs is overwritten, nothing of ours is lost. */
async function keepAsCopy(mine: Unsaved): Promise<void> {
  const copy = asCopy(mine.project);
  const at = mine.project.outputs.findIndex((o) => o.id === state().outputId);
  const saved = await call<{ revision: number }>(`/api/projects/${copy.id}`, "PUT", { base_revision: 0, project: copy });
  sendingNow = null;
  changed = false;
  localStorage.removeItem(UNSAVED);
  if (state().project?.id !== mine.project.id) return;
  revision = saved.revision;
  quietly(() => set({ project: copy, outputId: copy.outputs[at]?.id ?? null, saving: "saved" }));
  history.replaceState(history.state, "", addressOf(state()));
  attend(copy.id);
  void claim(copy.id);
  notify("This project was changed on another device. Your changes are in this copy.");
}

function quietly(change: () => void): void {
  quiet = true;
  try {
    change();
  } finally {
    quiet = false;
  }
}

const claim = (id: string) => call<{ before: string | null }>(`/api/projects/${id}/editor`, "POST", { device, name: deviceName });
const release = (id: string) => call(`/api/projects/${id}/editor/released`, "POST", { device, name: deviceName }).catch(() => {});

let onReleased: () => void = () => {};

/** Follow what other devices do with the project. */
function attend(id: string): void {
  leave();
  leave = listen(`project-${id}`, async (m) => {
    if (state().project && state().project!.id !== id) return;
    if (m.phase === "released" && m.device !== device) onReleased();
    if (m.phase === "editor" && m.device !== device) {
      await flush();
      set({ editedOn: m.name, clipId: null, itemId: null });
      void release(id);
    }
    if (m.phase === "saved" && m.revision > revision && !running && !waiting() && state().project) void reload(id);
  }, () => {
    if (state().editedOn) void reload(id);
  });
}

async function read(id: string): Promise<{ project: Project; media: Record<string, Media | null> }> {
  const got = await getProject(id);
  revision = got.project.revision;
  return got;
}

async function reload(id: string): Promise<void> {
  const got = await read(id).catch(() => null);
  if (!got || state().project?.id !== id) return;
  quietly(() => load({ project: got.project, media: { ...state().media, ...got.media }, transcripts: words_of(got.media) }));
  watchMedia();
}

const words_of = (media: Record<string, Media | null>) =>
  Object.fromEntries(Object.values(media).filter((m): m is Media => !!m).map((m) => [m.id, m.segments]));

async function takeOver(id: string): Promise<void> {
  // The answer of the other device can be here before the reply of the server.
  const released = new Promise<void>((resolve) => (onReleased = resolve));
  const { before } = await claim(id);
  // It saves what it has first. It may be gone.
  if (before) await Promise.race([released, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

export function firstView(p: Project): View {
  if (!p.outputs.length) return "cut";
  if (p.outputs.length > 1) return "cut";
  return "edit";
}

export async function openProject(id: string, view?: View, outputId?: string | null): Promise<void> {
  await flush();
  await sendUnsaved();
  attend(id);
  await takeOver(id).catch(() => {});
  const { project, media } = await read(id);
  changed = false;
  quietly(() => load({
    project, media, transcripts: words_of(media), view: view ?? firstView(project), clipId: null, itemId: null, panel: null, editedOn: null,
    outputId: project.outputs.find((o) => o.id === outputId)?.id ?? project.outputs[0]?.id ?? null,
    sourceId: project.sources[0]?.media_id ?? null, saving: "saved",
  }));
  watchMedia();
}

/** Put a project that is not on the server yet into the editor, and save it. */
export function startProject(project: Project, media: Record<string, Media | null>, view: View): void {
  revision = 0;
  quietly(() => load({
    project, media, transcripts: words_of(media), view, outputId: project.outputs[0]?.id ?? null, clipId: null, itemId: null,
    sourceId: project.sources[0]?.media_id ?? null, panel: null, editedOn: null,
  }));
  changed = true;
  attend(project.id);
  void claim(project.id).catch(() => {});
  void flush();
}

export async function editHere(): Promise<void> {
  const { project } = state();
  if (!project) return;
  await takeOver(project.id);
  await reload(project.id);
  set({ editedOn: null });
}

export async function closeProject(): Promise<void> {
  const { project } = state();
  await flush();
  leave();
  leave = () => {};
  if (project) void release(project.id);
}

/** Edits an earlier page was closed with. */
async function sendUnsaved(): Promise<void> {
  const raw = localStorage.getItem(UNSAVED);
  if (!raw) return;
  try {
    const kept: Unsaved = JSON.parse(raw);
    for (const [id, segments] of Object.entries(kept.transcripts)) await saveTranscript(id, segments);
    try {
      await call(`/api/projects/${kept.project.id}`, "PUT", { base_revision: kept.base, project: kept.project });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err;
      const copy = asCopy(kept.project);
      await call(`/api/projects/${copy.id}`, "PUT", { base_revision: 0, project: copy });
      notify(`"${kept.project.name}" was changed on another device. Your unsaved changes are in a copy.`);
    }
    localStorage.removeItem(UNSAVED);
  } catch (err) {
    console.warn("unsaved edits are kept for later:", err);
  }
}

export const addressOf = (s: { project: Project | null; view: View; outputId: string | null }) =>
  s.project && s.view !== "home" ? `/?project=${s.project.id}&view=${s.view}${s.outputId ? `&output=${s.outputId}` : ""}` : "/";

window.addEventListener("pagehide", () => {
  if (!state().project || (!waiting() && !running)) return;
  const kept = sendingNow && !waiting() ? sendingNow : snapshot();
  localStorage.setItem(UNSAVED, JSON.stringify(kept));
  if (running) return; // two saves at once would look like two devices
  const body = JSON.stringify({ base_revision: kept.base, project: kept.project });
  if (new Blob([body]).size < KEEPALIVE_MAX) {
    void fetch(`/api/projects/${kept.project.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
  }
});
