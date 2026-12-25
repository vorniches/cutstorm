/** What the buttons of the editor do. */
import { gesture, currentOutput, edit, editOutput, notify, report, set, useEditor, type View } from "../project/store";
import {
  addOutput, addSource, changeClip, changeInsert, chooseTake, duplicateClip, keepParts, MIN_CLIP, moveClip, nameFor, newClip, newOutput, newProject, removeClip, shapeOf, snapToWords,
  placePins, removeItem, split, trim, type Moment,
} from "../project/ops";
import { addFiles, evenOutNew, placeLater, sendUploads, take, uploadVideo, watchMedia, type Taken } from "../project/media";
import { carryPins } from "../project/pins";
import {
  clipAt, durationOf, outputFps, pinAt, placeEffects, placeInserts, placeOutput, sourceTime, transcriptOf, type Placed, type Shown,
} from "../project/timeline";
import { getMedia, hitOf, speechOf, uploadPicture, uploadTrack } from "../project/api";
import { player, usePlayer } from "../project/player";
import { addressOf, closeProject, startProject } from "../project/save";
import { useSettings } from "../project/settings";
import { newId, type Clip, type Effect, type Insert, type Media, type Output, type Pin, type Take } from "../project/types";

const state = useEditor.getState;
export const known = (): Record<string, Media> =>
  Object.fromEntries(Object.entries(state().media).filter(([, m]) => m)) as Record<string, Media>;

export function go(view: View, change: Parameters<typeof set>[0] = {}): void {
  player.pause();
  usePlayer.setState({ time: 0 });
  set({ view, panel: null, clipId: null, itemId: null, ...change });
  if (view !== "home" && view !== "cut" && !currentOutput(state())) wholeVideo();
  const address = addressOf(state());
  if (address !== location.pathname + location.search) history.pushState(null, "", address);
}

export async function goHome(): Promise<void> {
  player.pause();
  await closeProject();
  set({ project: null, view: "home", panel: null, clipId: null, itemId: null });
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
  const { itemId } = state();
  if (itemId && [...(currentOutput(state())?.inserts ?? []), ...(currentOutput(state())?.effects ?? [])].some((x) => x.id === itemId)) {
    editOutput((o) => removeItem(o, itemId));
    set({ itemId: null });
    return;
  }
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

/** Use another take, and play it. What is pinned to the clip goes to the same words. */
export async function putTake(clip: Clip, take: Take, others: Take[]): Promise<void> {
  const { project, transcripts } = state();
  const output = currentOutput(state());
  if (!project || !output) return;
  const said = (id: string) => transcriptOf(project, transcripts, id);
  let moments: Moment[];
  try {
    const found = carryPins(output, clip.id, clip, said(clip.media_id), take, said(take.media_id));
    // Waiting would cost a phone its permission to play.
    moments = Array.isArray(found) ? found : await found;
  } catch (err) {
    return report(err);
  }
  if (currentOutput(state()) !== output) return;
  const even = output.even_volume;
  editOutput((o) => {
    const next = placePins(chooseTake(o, clip.id, take, others), clip.id, moments);
    return even ? changeClip(next, clip.id, { volume: 1 }) : next;
  });
  if (even) void evenOutNew(take.media_id);
  set({ clipId: clip.id, itemId: null });
  // The new plan reaches the player with the next render.
  requestAnimationFrame(() => {
    const p = placeOutput(currentOutput(state())!, known()).find((x) => x.clip.id === clip.id);
    if (!p) return;
    player.seek(p.start);
    player.play();
  });
}

// ---------- inserts and sound effects ----------

export type Layer = { placed: Placed[]; inserts: Shown[]; effects: { effect: Effect; start: number }[] };

/** What lies over the clips, in output time. */
export function layerOf(output: Output, placed: Placed[]): Layer {
  const fps = outputFps(output.clips, known());
  return { placed, inserts: placeInserts(placed, fps, output.inserts), effects: placeEffects(placed, fps, output.effects) };
}

/** The moment at `t`, on the edge of a word when one is near. */
export function pinNear(placed: Placed[], t: number, within: number, ends = false): Pin {
  const { project, transcripts } = state();
  const pin = pinAt(placed, t, ends);
  const { clip } = placed.find((p) => p.clip.id === pin.clip)!;
  const at = snapToWords(transcriptOf(project!, transcripts, clip.media_id), pin.at, within);
  return at >= clip.in_sec && at <= clip.out_sec ? { ...pin, at } : pin;
}

const timeOf = (placed: Placed[], pin: Pin): number => {
  const p = placed.find((x) => x.clip.id === pin.clip)!;
  return p.start + pin.at - p.clip.in_sec;
};

const PICTURE_SEC = 4;
/** The playhead is seldom exactly on a word. */
const NEAR_SEC = 0.3;

const isPicture = (f: File) => (/^image\//.test(f.type) || /\.(png|jpe?g|webp|heic|avif|bmp)$/i.test(f.name)) && !/gif/i.test(f.type || f.name);

/** Put files over the clips, one after another from the playhead on. Or one in the place of an insert. */
export async function addInserts(files: File[], instead?: string): Promise<void> {
  const { time } = usePlayer.getState();
  const oid = state().outputId;
  let from = time;
  for (const file of files) {
    const m = isPicture(file) ? await uploadPicture(file) : await uploadVideo(file);
    if (m.is_audio_only) throw new Error(`${file.name} is a sound. Add it as a sound effect.`);
    if (state().outputId !== oid) return;
    set({ media: { ...state().media, [m.id]: m } });
    if (instead) return editOutput((o) => changeInsert(o, instead, { media_id: m.id, name: file.name, in_sec: 0 }));
    const next = putInsert(m, stem(file.name), from);
    if (next === null) return;
    from = next;
  }
}

/** Put a file over the clips at a time of the output. Answers when it ends. */
export function putInsert(m: Media, name: string, from: number): number | null {
  const output = currentOutput(state());
  if (!output?.clips.length) return null;
  const placed = placeOutput(output, known());
  const total = durationOf(placed);
  const start = pinNear(placed, Math.min(from, total - 0.2), NEAR_SEC);
  const at = timeOf(placed, start);
  const following = layerOf(output, placed).inserts.find((x) => x.start > at + 0.05)?.start ?? total;
  const until = at + (m.picture ? PICTURE_SEC : m.duration);
  const end = until < following - 0.1 ? pinNear(placed, until, m.picture ? NEAR_SEC : 0, true) : following < total ? "next" as const : pinAt(placed, total, true);
  const insert: Insert = {
    id: newId(), media_id: m.id, name, start, end, in_sec: 0, volume: 0, mode: "fit", size: 1, x: 50, y: 50, backdrop: true, check: false,
  };
  editOutput((o) => ({ ...o, inserts: [...o.inserts, insert] }));
  chooseItem(insert.id, at);
  return end === "next" ? following : timeOf(placed, end);
}

/** Add sounds at the start of the chosen insert, or at the playhead. */
export async function addEffects(files: File[]): Promise<void> {
  const h = here();
  if (!h) return;
  const { itemId, outputId } = state();
  const { time } = usePlayer.getState();
  const at = h.output.inserts.find((x) => x.id === itemId)?.start ?? pinNear(h.placed, time, NEAR_SEC);
  for (const file of files) {
    const track = await uploadTrack(file);
    const lead = await hitOf(track);
    const effect: Effect = { id: newId(), track_id: track.id, name: stem(track.name ?? file.name), duration: track.duration, volume: 1, at, lead, check: false };
    if (state().outputId !== outputId) return;
    editOutput((o) => ({ ...o, effects: [...o.effects, effect] }));
    chooseItem(effect.id);
  }
}

/** Choose an insert or an effect. An open panel shows it. */
export function chooseItem(itemId: string | null, seek?: number): void {
  set({ itemId, clipId: null, ...(itemId && state().panel ? { panel: "inserts" } : null) });
  if (seek === undefined) return;
  player.pause();
  requestAnimationFrame(() => player.seek(seek));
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
