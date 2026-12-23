import { getTranscript, saveEdits, type ProjectStatePayload } from "./api";
import { useStore, type Segment } from "./store";

/**
 * Saves edits to the server: the transcript (`segmentsSource`) and the project
 * state (style / position / size / canvas / trim / audio / toggles).
 *
 * Edits are collected per project and sent after a short pause. What is waiting
 * carries its own data, so it is saved even when the editor has moved on to
 * another project, and stays waiting until the server has accepted it.
 */

const SEGMENTS_DELAY_MS = 1200;
const PROJECT_DELAY_MS = 500;
const RETRY_MS = 3000;
// Edits still unsaved when the page closes; the next page load sends them.
const UNSAVED_KEY = "cutstorm-unsaved";
// Browsers refuse larger bodies in requests that outlive the page.
const KEEPALIVE_MAX_BYTES = 60_000;

type Edits = { segments?: Segment[]; project?: ProjectStatePayload };

const waiting = new Map<string, Edits>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const sending = new Map<string, Promise<boolean>>();

function projectSnapshot(s: ReturnType<typeof useStore.getState>): ProjectStatePayload {
  return {
    style: s.style,
    position: s.position,
    size: s.size,
    canvas: s.canvas,
    trim_range: s.trimRange,
    audio: {
      source_volume: s.audio.sourceVolume,
      extras: s.audio.extras.map((e) => ({
        id: e.id,
        volume: e.volume,
        name: e.name,
        duration: e.duration,
      })),
    },
    use_subs: s.useSubs,
    display_mode: s.style.mode,
    extra_segments: s.segmentsExtra,
    subtitle_track: s.subtitleTrack,
    watermark: s.watermark,
  };
}

function queue(id: string, edits: Edits, delay: number) {
  waiting.set(id, { ...waiting.get(id), ...edits });
  schedule(id, delay);
}

function schedule(id: string, delay: number) {
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => void flush(id), delay));
}

/** Every save says when it was made, so a later page load can tell which state is newer. */
function stamped(edits: Edits): Edits {
  return { ...edits, project: { ...edits.project, updated_at: Date.now() / 1000 } };
}

async function send(id: string): Promise<boolean> {
  const edits = waiting.get(id);
  if (!edits) return true;
  try {
    await saveEdits(id, stamped(edits));
  } catch (err) {
    if (err instanceof Error && err.message.endsWith(": 404")) {
      waiting.delete(id); // the project was deleted
      return true;
    }
    console.warn("autosave failed, retrying:", err);
    schedule(id, RETRY_MS);
    return false;
  }
  // Drop only what was sent: a newer edit may have come in meanwhile.
  const now = waiting.get(id);
  if (now) {
    const rest: Edits = { ...now };
    if (rest.segments === edits.segments) delete rest.segments;
    if (rest.project === edits.project) delete rest.project;
    if (rest.segments || rest.project) waiting.set(id, rest);
    else waiting.delete(id);
  }
  if (waiting.size === 0) localStorage.removeItem(UNSAVED_KEY);
  return true;
}

/** Send a project's waiting edits now. One request at a time per project, so an
 * older state can never land after a newer one. */
async function flush(id: string): Promise<void> {
  clearTimeout(timers.get(id));
  timers.delete(id);
  while (waiting.has(id)) {
    const running = sending.get(id);
    if (running) {
      if (!(await running)) return;
      continue;
    }
    const run = send(id).finally(() => sending.delete(id));
    sending.set(id, run);
    if (!(await run)) return;
  }
}

/** Save everything that is still waiting. Call before reading a project from the server. */
export async function flushAutosave(): Promise<void> {
  await Promise.all([...waiting.keys()].map(flush));
}

function keepUnsaved() {
  if (waiting.size === 0) return;
  try {
    localStorage.setItem(UNSAVED_KEY, JSON.stringify({ at: Date.now() / 1000, edits: Object.fromEntries(waiting) }));
  } catch (err) {
    console.warn("autosave: could not keep unsaved edits:", err);
  }
  // The page may never be opened again, so try to save on the way out too.
  for (const [id, edits] of waiting) {
    const body = JSON.stringify(stamped(edits));
    if (new Blob([body]).size > KEEPALIVE_MAX_BYTES) continue;
    void fetch(`/api/transcripts/${id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  }
}

/** Send the edits the previous page was closed with. Call before the first read. */
export async function restoreUnsaved(): Promise<void> {
  let kept: { at: number; edits: Record<string, Edits> };
  try {
    const raw = localStorage.getItem(UNSAVED_KEY);
    if (!raw) return;
    kept = JSON.parse(raw);
  } catch {
    localStorage.removeItem(UNSAVED_KEY);
    return;
  }
  for (const [id, edits] of Object.entries(kept.edits)) {
    try {
      // Someone else may have changed the project since; the newer state wins.
      const saved = (await getTranscript(id)).project?.updated_at ?? 0;
      if (saved <= kept.at + 1) waiting.set(id, { ...edits, ...waiting.get(id) });
    } catch (err) {
      // Unless the project is gone, the server is not up yet: keep the edits for a later load.
      if (!(err instanceof Error && err.message.endsWith(": 404"))) continue;
    }
    delete kept.edits[id];
  }
  await flushAutosave();
  if (Object.keys(kept.edits).length === 0 && waiting.size === 0) localStorage.removeItem(UNSAVED_KEY);
  else if (Object.keys(kept.edits).length > 0) localStorage.setItem(UNSAVED_KEY, JSON.stringify(kept));
}

export function setupAutosave() {
  window.addEventListener("pagehide", keepUnsaved);

  useStore.subscribe((state, prev) => {
    const id = state.videoId;
    if (id !== prev.videoId && prev.videoId) void flush(prev.videoId);
    if (!id) return;

    if (id !== prev.videoId) {
      // The transcript has just been read from the server. The project state
      // may be new (a fresh upload), so it is saved once.
      queue(id, { project: projectSnapshot(state) }, PROJECT_DELAY_MS);
      return;
    }

    // The on-disk transcript is the SOURCE-track whisper output. Edits made
    // while viewing the extra track land in `segmentsExtra` (project state),
    // not the transcript file, so autosave must follow `segmentsSource`.
    if (state.segmentsSource !== prev.segmentsSource) {
      queue(id, { segments: state.segmentsSource }, SEGMENTS_DELAY_MS);
    }

    const projectChanged =
      state.style !== prev.style ||
      state.position !== prev.position ||
      state.size !== prev.size ||
      state.canvas !== prev.canvas ||
      state.trimRange !== prev.trimRange ||
      state.audio !== prev.audio ||
      state.useSubs !== prev.useSubs ||
      state.segmentsExtra !== prev.segmentsExtra ||
      state.subtitleTrack !== prev.subtitleTrack ||
      state.watermark !== prev.watermark;
    if (projectChanged) queue(id, { project: projectSnapshot(state) }, PROJECT_DELAY_MS);
  });
}
