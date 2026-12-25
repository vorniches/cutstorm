/** What the buttons of the editor do. */
import { gesture, currentOutput, edit, editOutput, notify, report, set, useEditor, type View } from "../project/store";
import {
  addOutput, addSource, changeClip, chooseTake, duplicateClip, keepParts, MIN_CLIP, moveClip, nameFor, newClip, newOutput, newProject, removeClip, shapeOf, snapToWords,
  split, trim,
} from "../project/ops";
import { addFiles, evenOutNew, placeLater, sendUploads, take, watchMedia, type Taken } from "../project/media";
import { clipAt, placeOutput, sourceTime, transcriptOf, type Placed } from "../project/timeline";
import { getMedia, speechOf } from "../project/api";
import { player, usePlayer } from "../project/player";
import { addressOf, closeProject, startProject } from "../project/save";
import { useSettings } from "../project/settings";
import type { Clip, Media, Output, Take } from "../project/types";

const state = useEditor.getState;
export const known = (): Record<string, Media> =>
  Object.fromEntries(Object.entries(state().media).filter(([, m]) => m)) as Record<string, Media>;

export function go(view: View, change: Parameters<typeof set>[0] = {}): void {
  player.pause();
  usePlayer.setState({ time: 0 });
  set({ view, panel: null, clipId: null, ...change });
  if (view !== "home" && view !== "cut" && !currentOutput(state())) wholeVideo();
  const address = addressOf(state());
  if (address !== location.pathname + location.search) history.pushState(null, "", address);
}

export async function goHome(): Promise<void> {
  player.pause();
  await closeProject();
  set({ project: null, view: "home", panel: null, clipId: null });
  history.pushState(null, "", "/");
}

/** Edit and Join need a video to work on: everything there is, until something is cut. */
function wholeVideo(): void {
  const { project } = state();
  if (!project) return;
  const media = known();
  const first = project.outputs[0];
  if (first) return set({ outputId: first.id });
  const clips = project.sources.filter((s) => media[s.media_id]).map((s) => newClip(s.media_id, 0, media[s.media_id].duration));
  if (!clips.length) return;
  const output = newOutput(project, project.name, clips, media, shapeOf(media[clips[0].media_id]), useSettings.getState().look);
  edit((p) => addOutput(p, output));
  set({ outputId: output.id });
}

const stem = (name: string) => name.replace(/\.[^.]{2,4}$/, "");

/** New files: one is there to be cut, several to be joined. */
export async function startWith(files: File[]): Promise<void> {
  try {
    begin(await take(files));
    void sendUploads();
  } catch (err) {
    report(err);
  }
}

export async function startWithMedia(id: string): Promise<void> {
  const media = await getMedia(id);
  begin([{ id, name: media.name ?? "Video", media }]);
}

function begin(taken: Taken[]): void {
  const media = Object.fromEntries(taken.map((t) => [t.id, t.media]));
  let project = taken.reduce((p, t) => addSource(p, t.id, t.name), newProject(stem(taken[0].name)));
  if (taken.length > 1) {
    const ready = taken.filter((t) => t.media) as (Taken & { media: Media })[];
    const clips = ready.map((t) => newClip(t.id, 0, t.media.duration));
    const output = { ...newOutput(project, project.name, clips, media as Record<string, Media>, shapeOf(ready[0]?.media), useSettings.getState().look), even_volume: true };
    project = addOutput(project, output);
    for (const t of taken) if (!t.media) placeLater.set(t.id, output.id);
  }
  startProject(project, media, taken.length > 1 ? "join" : "cut");
  watchMedia();
  history.pushState(null, "", addressOf(state()));
}

/** More files for the open project; in Join and Edit they become clips at its end. */
export async function addMore(files: File[]): Promise<void> {
  try {
    const taken = await addFiles(files);
    const { view, outputId } = state();
    if (view === "cut" || !outputId) {
      set({ sourceId: taken[0].id });
      return;
    }
    const clips = taken.filter((t) => t.media).map((t) => newClip(t.id, 0, t.media!.duration));
    editOutput((o) => ({ ...o, clips: [...o.clips, ...clips] }));
    for (const t of taken) if (!t.media) placeLater.set(t.id, outputId);
  } catch (err) {
    report(err);
  }
}

export async function addMedia(id: string): Promise<void> {
  const media = await getMedia(id);
  set({ media: { ...state().media, [id]: media } });
  edit((p) => addSource(p, id, media.name));
  if (state().view === "cut") set({ sourceId: id });
  else editOutput((o) => ({ ...o, clips: [...o.clips, newClip(id, 0, media.duration)] }));
  watchMedia();
  void evenOutNew(id);
}

// ---------- clips ----------

export function here(): { output: Output; placed: Placed[]; index: number; at: number } | null {
  const output = currentOutput(state());
  if (!output?.clips.length) return null;
  const placed = placeOutput(output, known());
  const { time } = usePlayer.getState();
  const index = clipAt(placed, time);
  return { output, placed, index, at: sourceTime(placed[index], time) };
}

/** The selected clip, or the one under the playhead. */
export function chosenClip(): Clip | null {
  const h = here();
  if (!h) return null;
  return h.output.clips.find((c) => c.id === state().clipId) ?? h.placed[h.index].clip;
}

export function splitHere(): void {
  const h = here();
  if (!h) return;
  const { clip } = h.placed[h.index];
  editOutput((o) => split(o, clip.id, h.at));
  const after = currentOutput(state());
  const i = after?.clips.findIndex((c) => c.id === clip.id) ?? -1;
  if (after && after !== h.output && state().clipId) set({ clipId: after.clips[i + 1].id });
}

export function deleteClip(): void {
  const clip = chosenClip();
  if (!clip) return;
  editOutput((o) => removeClip(o, clip.id));
  set({ clipId: null });
}

export function copyClip(): void {
  const clip = chosenClip();
  if (clip) editOutput((o) => duplicateClip(o, clip.id));
}

export function trimToHere(edge: "in" | "out"): void {
  const h = here();
  if (!h) return;
  const clip = h.placed[h.index].clip;
  editOutput((o) => trim(o, clip.id, edge, h.at, known()[clip.media_id]?.duration ?? clip.out_sec));
  if (edge === "in") player.seek(h.placed[h.index].start);
}

export function moveBy(id: string, by: number): void {
  const i = currentOutput(state())?.clips.findIndex((c) => c.id === id) ?? -1;
  if (i >= 0) editOutput((o) => moveClip(o, id, i + by));
}

export async function pausesOf(clip: Clip, threshold_sec: number, padding_sec: number): Promise<[number, number][]> {
  const { project, transcripts } = state();
  return speechOf(clip.media_id, {
    in_sec: clip.in_sec, out_sec: clip.out_sec, segments: transcriptOf(project!, transcripts, clip.media_id), threshold_sec, padding_sec,
  });
}

export function removePauses(clip: Clip, keep: [number, number][]): void {
  editOutput((o) => keepParts(o, clip.id, keep));
  set({ panel: null });
}

/** Use another take, and play it. */
export function putTake(clip: Clip, take: Take, others: Take[]): void {
  const even = currentOutput(state())?.even_volume;
  editOutput((o) => {
    const next = chooseTake(o, clip.id, take, others);
    return even ? changeClip(next, clip.id, { volume: 1 }) : next;
  });
  if (even) void evenOutNew(take.media_id);
  set({ clipId: clip.id });
  // The new plan reaches the player with the next render.
  requestAnimationFrame(() => {
    const p = placeOutput(currentOutput(state())!, known()).find((x) => x.clip.id === clip.id);
    if (!p) return;
    player.seek(p.start);
    player.play();
  });
}

// ---------- cutting a long video ----------

export function makeShort(from: number, to: number): void {
  const { project, sourceId, transcripts } = state();
  const media = known();
  if (!project || !sourceId || !media[sourceId]) return;
  const words = transcriptOf(project, transcripts, sourceId);
  const a = Math.max(0, snapToWords(words, Math.min(from, to), 0.3));
  const b = Math.min(media[sourceId].duration, snapToWords(words, Math.max(from, to), 0.3));
  if (b - a < MIN_CLIP) return notify("That is too short for a clip. Let the video play a little longer.");
  const output = newOutput(project, nameFor(project, words, a, b), [newClip(sourceId, a, b)], media, "9:16", useSettings.getState().look);
  const done = gesture();
  edit((p) => addOutput(p, output));
  done();
  set({ outputId: output.id });
}
