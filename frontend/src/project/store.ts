import { create } from "zustand";
import { temporal } from "zundo";
import type { Segment } from "../captions/types";
import { renameMedia } from "./ops";
import type { Media, Output, Project } from "./types";

export type View = "home" | "cut" | "join" | "edit" | "export";
export type Panel = "words" | "captions" | "frame" | "sound" | "takes" | "settings" | "inserts" | "pauses" | "fit" | null;

type State = {
  project: Project | null;
  /** Null for a file that is not on the server (yet). */
  media: Record<string, Media | null>;
  /** What was said in every media file, in source time. */
  transcripts: Record<string, Segment[]>;
  view: View;
  outputId: string | null;
  clipId: string | null;
  /** The chosen insert or sound effect. Then no clip is chosen. */
  itemId: string | null;
  /** The source shown in Cut. */
  sourceId: string | null;
  panel: Panel;
  /** The name of the device that edits this project instead of us. */
  editedOn: string | null;
  saving: "saved" | "saving" | "offline";
  notice: string | null;
};

const empty: State = {
  project: null, media: {}, transcripts: {}, view: "home", outputId: null, clipId: null, itemId: null, sourceId: null,
  panel: null, editedOn: null, saving: "saved", notice: null,
};

type Undoable = Pick<State, "project" | "transcripts">;

export const useEditor = create<State>()(
  temporal(() => empty, {
    partialize: (s): Undoable => ({ project: s.project, transcripts: s.transcripts }),
    equality: (a, b) => a.project === b.project && a.transcripts === b.transcripts,
    limit: 200,
  }),
);

const get = useEditor.getState;
export const set = useEditor.setState;
const history = () => useEditor.temporal.getState();

export const notify = (notice: string | null) => set({ notice });
export const report = (err: unknown) => notify(err instanceof Error ? err.message : String(err));

/** Change the project; one step of undo. */
export function edit(change: (p: Project) => Project): void {
  const { project, editedOn } = get();
  if (!project || editedOn) return;
  const next = change(project);
  if (next !== project) set({ project: next });
}

export function editOutput(change: (o: Output) => Output, id = get().outputId): void {
  edit((p) => ({ ...p, outputs: p.outputs.map((o) => (o.id === id ? change(o) : o)) }));
}

/** What was there when the gesture under way began. */
let began: Undoable | null = null;

/** Everything until the returned function is called is one step of undo. */
export function gesture(): () => void {
  if (began) return () => {};
  const { project, transcripts } = get();
  began = { project, transcripts };
  history().pause();
  return () => {
    const before = began;
    began = null;
    history().resume();
    if (!before || (before.project === get().project && before.transcripts === get().transcripts)) return;
    useEditor.temporal.setState((t) => ({ pastStates: [...t.pastStates, before].slice(-200), futureStates: [] }));
  };
}

export function editTranscript(mediaId: string, change: (list: Segment[]) => Segment[]): void {
  const { project, transcripts, editedOn } = get();
  if (!project || editedOn) return;
  const track = project.sources.find((s) => s.media_id === mediaId)?.caption_track ?? "source";
  if (track === "source") set({ transcripts: { ...transcripts, [mediaId]: change(transcripts[mediaId] ?? []) } });
  else editTrackSegments(track, change);
}

export function editTrackSegments(track: string, change: (list: Segment[]) => Segment[]): void {
  edit((p) => ({ ...p, track_segments: { ...p.track_segments, [track]: change(p.track_segments[track] ?? []) } }));
}

/** True while words from the server are put in: they need no saving. */
export const amending = { now: false };

/** A change the user did not make: not a step of undo, and undo does not take it back. */
export function amend(change: (s: Undoable) => Undoable): void {
  const h = history();
  h.pause();
  amending.now = true;
  set(change(get()));
  amending.now = false;
  if (began) began = change(began);
  else h.resume();
  useEditor.temporal.setState((t) => ({
    pastStates: t.pastStates.map((s) => change(s as Undoable)),
    futureStates: t.futureStates.map((s) => change(s as Undoable)),
  }));
}

export function load(state: Partial<State>): void {
  began = null;
  history().pause();
  set(state);
  history().resume();
  history().clear();
}

export function clear(): void {
  load({ ...empty, saving: get().saving });
}

export function receiveMedia(m: Media): void {
  set({ media: { ...get().media, [m.id]: m } });
  // While a file is being transcribed its words come from the server only.
  amend((s) => ({ ...s, transcripts: { ...s.transcripts, [m.id]: m.segments } }));
}

export function replaceMedia(from: string, m: Media): void {
  const { [from]: _gone, ...media } = get().media;
  set({ media: { ...media, [m.id]: m }, sourceId: get().sourceId === from ? m.id : get().sourceId });
  amend((s) => {
    if (!s.project) return s;
    const p = renameMedia(s.project, from, m.id);
    const outputs = p.outputs.map((o) => ({
      ...o, clips: o.clips.map((c) => (c.media_id === m.id && c.out_sec > m.duration && c.in_sec < m.duration ? { ...c, out_sec: m.duration } : c)),
    }));
    return { project: { ...p, outputs }, transcripts: { ...s.transcripts, [m.id]: m.segments } };
  });
}

export const undo = () => !get().editedOn && !began && history().undo();
export const redo = () => !get().editedOn && !began && history().redo();

export const currentOutput = (s: State): Output | null => s.project?.outputs.find((o) => o.id === s.outputId) ?? null;
/** A clip of the current output is drawn from a page. */
export const hasLive = (s: State): boolean => {
  const o = currentOutput(s);
  return !!o && [...o.clips, ...o.inserts].some((x) => s.media[x.media_id]?.live);
};

(window as any).cutstorm = { useEditor };
