/** Settings of clips that are drawn from a page. A changed setting makes a new file; until it is drawn the clip keeps the old one. */
import { create } from "zustand";
import { ApiError, call, getMedia } from "./api";
import { watchMedia } from "./media";
import { textOf } from "./line";
import { changeClip, changeInsert, changeOutput, placePins, redrawnClip, type Moment } from "./ops";
import { carryPins, wordsIn, wordsOf } from "./pins";
import { set, useEditor } from "./store";
import { transcriptOf } from "./timeline";
import type { Media, Project } from "./types";

export type Values = Record<string, unknown>;
export type Redraw = {
  output: string;
  /** A clip, or an insert. */
  clip: string;
  /** The file the clip had when its settings were changed. */
  from: string;
  values: Values;
  /** The file being drawn, once the server knows about it. */
  id: string | null;
  percent: number;
  error: string | null;
};

export const useRedraws = create<Record<string, Redraw>>(() => ({}));
export const redrawKey = (output: string, clip: string) => `${output}/${clip}`;

/** What the settings of a clip are now, counting changes that are not drawn yet. */
export function valuesOf(m: Media, redraw?: Redraw): Values {
  const own = Object.fromEntries((m.live?.settings ?? []).map((s) => [s.id, s.value]));
  return { ...own, ...m.live?.values, ...(redraw?.from === m.id ? redraw.values : null) };
}

// ---------- changes that are under way ----------

const DELAY_MS = 800;
const ASK_MS = 400;
const UNDRAWN = "cutstorm-undrawn-";
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let projectId: string | null = null;

/** Kept in the browser too: closing the page must not lose a change. */
function keep(): void {
  if (!projectId) return;
  const all = Object.values(useRedraws.getState()).map(({ output, clip, from, values }) => ({ output, clip, from, values }));
  if (all.length) localStorage.setItem(UNDRAWN + projectId, JSON.stringify(all));
  else localStorage.removeItem(UNDRAWN + projectId);
}

function put(key: string, r: Redraw | null): void {
  const { [key]: _gone, ...rest } = useRedraws.getState();
  useRedraws.setState(r ? { ...rest, [key]: r } : rest, true);
}
const patch = (key: string, change: Partial<Redraw>) => {
  const r = useRedraws.getState()[key];
  if (r) put(key, { ...r, ...change });
};

function later(key: string, ms: number): void {
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(() => void draw(key), ms));
}

/** Stop a drawing nobody waits for any more. */
function drop(id: string | null): void {
  if (id && !Object.values(useRedraws.getState()).some((r) => r.id === id)) void call(`/api/export/${id}/cancel`, "POST").catch(() => {});
}

export function changeSetting(output: string, clip: { id: string; media_id: string }, values: Values): void {
  const key = redrawKey(output, clip.id);
  const before = useRedraws.getState()[key];
  const same = before?.from === clip.media_id ? before : undefined;
  put(key, { output, clip: clip.id, from: clip.media_id, values: { ...same?.values, ...values }, id: same?.id ?? null, percent: same?.percent ?? 0, error: null });
  keep();
  later(key, DELAY_MS);
}

export function forgetChange(key: string): void {
  const r = useRedraws.getState()[key];
  clearTimeout(timers.get(key));
  put(key, null);
  keep();
  drop(r?.id ?? null);
}

const insertOf = (p: Project | null, r: Redraw) => p?.outputs.find((o) => o.id === r.output)?.inserts.find((x) => x.id === r.clip);
const clipOf = (p: Project | null, r: Redraw) => p?.outputs.find((o) => o.id === r.output)?.clips.find((c) => c.id === r.clip);

/** Ask for the new file, or how far it is, and put it into the clip when it is there. */
async function draw(key: string): Promise<void> {
  const r = useRedraws.getState()[key];
  const { project, editedOn } = useEditor.getState();
  if (!r || !project || project.id !== projectId) return;
  if (editedOn) return later(key, 2000);
  if ((clipOf(project, r) ?? insertOf(project, r))?.media_id !== r.from) return forgetChange(key);
  let made: Media;
  try {
    // The same values give the same file, so asking twice does no harm.
    made = await call<Media>(`/api/media/${r.from}/live`, "POST", { values: r.values });
    while (made.status === "pending") {
      if (useRedraws.getState()[key]?.values !== r.values || projectId !== project.id) return;
      const old = useRedraws.getState()[key].id;
      patch(key, { id: made.id, percent: made.percent ?? 0 });
      if (old !== made.id) drop(old);
      await new Promise((next) => setTimeout(next, ASK_MS));
      made = await getMedia(made.id);
    }
  } catch (err) {
    if (useRedraws.getState()[key]?.values !== r.values || projectId !== project.id) return;
    if (err instanceof ApiError && err.status < 500) {
      // 404 on a file that was being drawn: the server was started again and has forgotten it.
      const lost = err.status === 404 && useRedraws.getState()[key].id;
      patch(key, { id: null, error: lost ? null : err.message });
      if (!lost) return;
    }
    return later(key, 3000);
  }
  if (useRedraws.getState()[key]?.values !== r.values || projectId !== project.id) return;
  // Stopped for values that were wanted again a moment later.
  if (made.status === "cancelled") return later(key, 500);
  if (made.status !== "done") return patch(key, { id: null, error: made.error ?? "The page could not be drawn." });
  if (useEditor.getState().editedOn) return later(key, 2000);
  let moments: Moment[] | null;
  try {
    moments = await carried(r, made);
  } catch {
    return later(key, 3000);
  }
  if (useRedraws.getState()[key]?.values !== r.values || projectId !== project.id) return;
  use(r, made, moments);
  put(key, null);
  keep();
}

/** Where the pinned moments of the clip are in the new file. Null when they stay where they are. */
function carried(r: Redraw, made: Media): Moment[] | null | Promise<Moment[]> {
  const { project, media, transcripts } = useEditor.getState();
  const old = media[r.from];
  const output = project?.outputs.find((o) => o.id === r.output);
  const clip = clipOf(project, r);
  if (!project || !old || !output || !clip || made.live?.words === old.live?.words) return null;
  const next = clipOf(redrawnClip(project, r.output, r.clip, old, made), r)!;
  return carryPins(output, r.clip, clip, transcriptOf(project, transcripts, r.from), next, made.segments, null);
}

/** One step of undo. */
function use(r: Redraw, made: Media, moments: Moment[] | null): void {
  const { project, media, transcripts, sourceId } = useEditor.getState();
  const old = media[r.from];
  const insert = insertOf(project, r);
  if (project && old && insert?.media_id === r.from) {
    const in_sec = Math.min(insert.in_sec, Math.max(0, made.duration - 0.1));
    set({ project: changeOutput(project, r.output, (o) => changeInsert(o, insert.id, { media_id: made.id, in_sec })), media: { ...media, [made.id]: made } });
    return watchMedia();
  }
  if (!project || !old || clipOf(project, r)?.media_id !== r.from) return;
  const drawn = redrawnClip(project, r.output, r.clip, old, made);
  const placed = changeOutput(drawn, r.output, () => placePins(
    project.outputs.find((o) => o.id === r.output)!, r.clip, moments, () => drawn.outputs.find((o) => o.id === r.output)!));
  // The page has said its line anew.
  const next = changeOutput(placed, r.output, (o) => {
    const clip = o.clips.find((c) => c.id === r.clip);
    return clip?.line && made.live?.words !== old.live?.words ? changeClip(o, r.clip, { line: textOf(wordsIn(wordsOf(made.segments), clip)) || null }) : o;
  });
  // Corrected captions stay when the page says the same words at the same times.
  const words = made.live?.words === old.live?.words ? transcripts[r.from] ?? made.segments : made.segments;
  set({
    project: next, media: { ...media, [made.id]: made }, transcripts: { ...transcripts, [made.id]: words },
    sourceId: next.sources.some((s) => s.media_id === sourceId) ? sourceId : made.id,
  });
  watchMedia();
}

/** Go on with the changes of a project until the returned function is called. */
export function followRedraws(id: string): () => void {
  projectId = id;
  useRedraws.setState({}, true);
  try {
    for (const r of JSON.parse(localStorage.getItem(UNDRAWN + id) ?? "[]") as Redraw[]) {
      const key = redrawKey(r.output, r.clip);
      put(key, { ...r, id: null, percent: 0, error: null });
      later(key, 0);
    }
  } catch {
    localStorage.removeItem(UNDRAWN + id);
  }
  return () => {
    projectId = null;
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    useRedraws.setState({}, true);
  };
}
