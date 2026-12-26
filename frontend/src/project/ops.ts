/** Edits of a project: each takes one and returns a changed copy. */
import type { AspectPreset, CanvasConfig, Segment, Style, Word } from "../captions/types";
import { lengthOf, moveAt, movesOf } from "./timeline";
import { newId, type Captions, type Clip, type Effect, type Fit, type Frame, type Insert, type Look, type Media, type Move, type Output, type Pin, type Project, type Take, type Track, type Was } from "./types";

export const MIN_CLIP = 0.1;

export const defaultStyle: Style = {
  font_family: "Anton", font_size: 78, bold: false, italic: false, uppercase: false,
  text_color: "#FFFFFF", outline_color: "#000000", outline_width: 5, shadow_offset: 2, shadow_color: "#000000",
  bg_color: "#000000", bg_opacity: 0, bg_padding: 8, bg_radius: 0, bg_fit: false, alignment: "center",
  fade_in_ms: 0, fade_out_ms: 0, mode: "karaoke", words_per_chunk: 3, active_word_color: "#FFD400",
};

export function newProject(name: string): Project {
  return {
    version: 2, id: newId(), name, revision: 0, updated_at: 0, preset: null, sources: [], outputs: [], track_segments: {},
  };
}

const canvasOf = (preset: AspectPreset, bg = "#000000"): CanvasConfig => ({
  mode: "preset", preset, crop_anchor: "center", custom: { x_pct: 10, y_pct: 10, w_pct: 80, h_pct: 80 }, bg_color: bg,
});

export function shapeOf(media: Media | undefined): AspectPreset {
  if (!media || media.is_audio_only || !media.width) return "9:16";
  const ratio = media.width / media.height;
  return ratio > 1.2 ? "16:9" : ratio < 0.7 ? "9:16" : ratio < 0.9 ? "4:5" : "1:1";
}

export function newClip(media: string, in_sec: number, out_sec: number, volume = 1): Clip {
  return { id: newId(), media_id: media, in_sec, out_sec, volume, frame: null, moves: [], takes: [] };
}

/** All of one video, in its own shape: made by opening Edit, not by cutting. */
function isWhole(o: Output, media: Record<string, Media>): boolean {
  const m = o.clips.length === 1 ? media[o.clips[0].media_id] : undefined;
  return !!m && o.clips[0].out_sec - o.clips[0].in_sec > m.duration - 0.1 && o.canvas.mode === "preset" && o.canvas.preset === shapeOf(m);
}

/** An output that looks like the last one of the project, or as new projects should. */
export function newOutput(
  project: Project, name: string, clips: Clip[], media: Record<string, Media>, preset: AspectPreset, look: Look | null = null,
): Output {
  const like = project.outputs[project.outputs.length - 1];
  const shaped = like && !isWhole(like, media) ? like : look;
  const sound = clips[0] && media[clips[0].media_id]?.is_audio_only;
  const captions: Captions = like ?? look
    ? { ...(like ?? look)!.captions, track: "clips" }
    : { enabled: true, track: "clips", style: defaultStyle, position: { x_pct: 8, y_pct: 68 }, size: { w_pct: 84, h_pct: 12 } };
  return {
    id: newId(), name, clips, captions,
    canvas: (sound ? like : shaped)?.canvas ?? canvasOf(sound ? "9:16" : preset, sound ? "#00B140" : "#000000"),
    tracks: [], source_volume: like?.source_volume ?? 1, loop: false, watermark: (like ?? look)?.watermark ?? true, even_volume: false, inserts: [], effects: [],
  };
}

export function addSource(p: Project, mediaId: string, name: string | null): Project {
  if (p.sources.some((s) => s.media_id === mediaId)) return p;
  return { ...p, sources: [...p.sources, { media_id: mediaId, name, linked_tracks: [], caption_track: "source", volume: 1 }] };
}

/** Drop a source with everything cut from it. */
export function removeSource(p: Project, mediaId: string): Project {
  const outputs = p.outputs
    .map((o) => o.clips.filter((c) => c.media_id === mediaId).reduce((x, c) => removeClip(x, c.id), o))
    .map((o) => ({ ...o, clips: o.clips.map((c) => ({ ...c, takes: c.takes.filter((t) => t.media_id !== mediaId) })) }))
    .filter((o, i) => o.clips.length || !p.outputs[i].clips.length);
  return { ...p, sources: p.sources.filter((s) => s.media_id !== mediaId), outputs };
}

/** An uploaded file got its real id. */
export function renameMedia(p: Project, from: string, to: string): Project {
  if (!p.sources.some((s) => s.media_id === from)) return p;
  const known = p.sources.some((s) => s.media_id === to);
  const renamed = <T extends Take>(t: T): T => (t.media_id === from ? { ...t, media_id: to } : t);
  return {
    ...p,
    sources: known ? p.sources.filter((s) => s.media_id !== from) : p.sources.map((s) => (s.media_id === from ? { ...s, media_id: to } : s)),
    outputs: p.outputs.map((o) => ({ ...o, clips: o.clips.map((c) => ({ ...renamed(c), takes: c.takes.map(renamed) })) })),
  };
}

export const addOutput = (p: Project, o: Output): Project => ({ ...p, outputs: [...p.outputs, o] });
export const removeOutput = (p: Project, id: string): Project => ({ ...p, outputs: p.outputs.filter((o) => o.id !== id) });

export function changeOutput(p: Project, id: string, change: (o: Output) => Output): Project {
  return { ...p, outputs: p.outputs.map((o) => (o.id === id ? change(o) : o)) };
}

export function duplicateOutput(p: Project, id: string): Project {
  const at = p.outputs.findIndex((o) => o.id === id);
  if (at < 0) return p;
  const copy = { ...p.outputs[at], id: newId(), name: `${p.outputs[at].name} copy` };
  return { ...p, outputs: [...p.outputs.slice(0, at + 1), copy, ...p.outputs.slice(at + 1)] };
}

/** "Short 3", or the first words said in it. */
export function nameFor(project: Project, words: Segment[], from: number, to: number): string {
  const said = words.flatMap((s) => (s.words?.length ? s.words : [s])).filter((w) => (w.start + w.end) / 2 > from && (w.start + w.end) / 2 < to);
  let name = "";
  for (const t of said.map((w) => w.text.trim()).join(" ").split(/\s+/)) {
    if ((name + t).length > 40) break;
    name += `${name && " "}${t}`;
  }
  name = name.replace(/[\s.,:;!?…–-]+$/, "");
  const taken = new Set(project.outputs.map((o) => o.name));
  if (name && !taken.has(name)) return name;
  let n = project.outputs.length + 1;
  while (taken.has(`Short ${n}`)) n++;
  return `Short ${n}`;
}

/** Give every output the format and captions of one. */
export function applyLook(p: Project, id: string): Project {
  const from = p.outputs.find((o) => o.id === id);
  if (!from) return p;
  return {
    ...p,
    outputs: p.outputs.map((o) => ({
      ...o, canvas: from.canvas, watermark: from.watermark, captions: { ...from.captions, track: o.captions.track },
    })),
  };
}

export function changeClip(o: Output, id: string, patch: Partial<Clip>): Output {
  return { ...o, clips: o.clips.map((c) => (c.id === id ? { ...c, ...patch } : c)) };
}

/** The other takes are of the whole line, so its parts go without them: Takes finds them again by the words. */
export function split(o: Output, id: string, at: number, lines: [string, string] | null = null): Output {
  const i = o.clips.findIndex((c) => c.id === id);
  const c = o.clips[i];
  if (!c || at < c.in_sec + MIN_CLIP || at > c.out_sec - MIN_CLIP) return o;
  const moves = fixedMoves(c);
  return intoParts(o, i, [
    { ...c, out_sec: at, moves, takes: [], line: lines?.[0] || null },
    { ...c, id: newId(), in_sec: at, moves: moves.map(again), takes: [], line: lines?.[1] || null },
  ]);
}

export function trim(o: Output, id: string, edge: "in" | "out", at: number, duration: number): Output {
  const c = o.clips.find((x) => x.id === id);
  if (!c) return o;
  return changeClip(o, id, edge === "in"
    ? { in_sec: Math.min(Math.max(at, 0), c.out_sec - MIN_CLIP) }
    : { out_sec: Math.max(Math.min(at, duration), c.in_sec + MIN_CLIP) });
}

/** Inserts that go on in other clips keep the part that is there. */
export function removeClip(o: Output, id: string): Output {
  const i = o.clips.findIndex((c) => c.id === id);
  if (i < 0) return o;
  const place = (p: Pin) => o.clips.findIndex((c) => c.id === p.clip);
  const [before, after] = [o.clips[i - 1], o.clips[i + 1]];
  const inserts = o.inserts.flatMap((x): Insert[] => {
    const end = isPin(x.end) ? place(x.end) : -1;
    if (x.start.clip === id) return end > i ? [{ ...x, start: { clip: after.id, at: after.in_sec } }] : [];
    if (end !== i) return [x];
    const last = place(x.start) < i ? before : o.clips[place(x.start)];
    return last ? [{ ...x, end: { clip: last.id, at: last.out_sec } }] : [];
  });
  // Music goes on from where the clip was.
  const tracks = o.tracks.map((t): Track => ({
    ...t,
    ...(isPin(t.start) && t.start.clip === id && { start: after ? { clip: after.id, at: after.in_sec } : before ? { clip: before.id, at: before.out_sec } : 0 }),
    ...(isPin(t.end) && t.end.clip === id && { end: before ? { clip: before.id, at: before.out_sec } : after ? { clip: after.id, at: after.in_sec } : null }),
  }));
  return { ...o, clips: o.clips.filter((c) => c.id !== id), tracks, inserts, effects: o.effects.filter((e) => e.at.clip !== id) };
}

export function duplicateClip(o: Output, id: string): Output {
  const i = o.clips.findIndex((c) => c.id === id);
  if (i < 0) return o;
  const copy = { ...o.clips[i], id: newId(), moves: o.clips[i].moves.map(again) };
  const there = (p: Pin): Pin => ({ clip: copy.id, at: p.at });
  // What lies over this clip alone is copied with it.
  const inserts = o.inserts.filter((x) => x.start.clip === id && (!isPin(x.end) || x.end.clip === id))
    .map((x) => ({ ...x, id: newId(), start: there(x.start), end: isPin(x.end) ? there(x.end) : x.end }));
  const effects = o.effects.filter((e) => e.at.clip === id).map((e) => ({ ...e, id: newId(), at: there(e.at) }));
  return {
    ...o, clips: [...o.clips.slice(0, i + 1), copy, ...o.clips.slice(i + 1)], inserts: [...o.inserts, ...inserts], effects: [...o.effects, ...effects],
  };
}

export function moveClip(o: Output, id: string, to: number): Output {
  const clip = o.clips.find((c) => c.id === id);
  if (!clip) return o;
  const rest = o.clips.filter((c) => c.id !== id);
  const at = Math.min(Math.max(to, 0), rest.length);
  return { ...o, clips: [...rest.slice(0, at), clip, ...rest.slice(at)] };
}

/** Put the given parts of a clip in its place. */
export function keepParts(o: Output, id: string, parts: [number, number][], lines: string[] | null = null): Output {
  const i = o.clips.findIndex((c) => c.id === id);
  if (i < 0 || !parts.length) return o;
  const moves = parts.length > 1 ? fixedMoves(o.clips[i]) : o.clips[i].moves;
  const made = parts.map(([a, b], n) => ({ ...o.clips[i], id: n === 0 ? id : newId(), in_sec: a, out_sec: b, moves: n === 0 ? moves : moves.map(again), takes: parts.length > 1 ? [] : o.clips[i].takes, line: parts.length > 1 ? lines?.[n] || null : o.clips[i].line }));
  return intoParts(o, i, made);
}

// ---------- moves of the frame ----------

const again = (m: Move): Move => ({ ...m, id: newId() });

/** Every part of a clip keeps all of its moves, so the picture goes on over the cut. One "until the end" would
 * end at another time in each part. */
const fixedMoves = (c: Clip): Move[] => c.moves.map((m) => (m.duration === "next" ? { ...m, duration: lengthOf(c, m) } : m));

/** Without the moves that are over before the clip begins or that it never gets to. */
function onlySeen(c: Clip): Clip {
  const before = moveAt(c, c.in_sec - 1e-3);
  return { ...c, frame: before?.frame ?? c.frame, moves: movesOf(c).filter((m) => m.at >= c.in_sec - 1e-3 && m.at < c.out_sec) };
}

/** Put a move into a clip. One that begins at the same moment gives way. */
export function addMove(o: Output, clip: string, move: Move): Output {
  return { ...o, clips: o.clips.map((c) => (c.id === clip ? { ...c, moves: [...c.moves.filter((m) => Math.abs(m.at - move.at) > 0.05), move] } : c)) };
}

export const changeMove = (o: Output, id: string, patch: Partial<Move>): Output =>
  ({ ...o, clips: o.clips.map((c) => (c.moves.some((m) => m.id === id) ? { ...c, moves: c.moves.map((m) => (m.id === id ? { ...m, ...patch } : m)) } : c)) });

/** Begin a move at another time. Sounds on its beginning and on its end go with it. */
export function shiftMove(o: Output, clip: Clip, m: Move, at: number): Output {
  const by = at - m.at;
  const ends = [m.at, m.at + lengthOf(clip, m)];
  return {
    ...changeMove(o, m.id, { at, was: null }),
    effects: o.effects.map((e) => (e.at.clip === clip.id && ends.some((t) => Math.abs(t - e.at.at) < 1e-3) ? { ...e, at: { ...e.at, at: e.at.at + by } } : e)),
  };
}

/** Change the frame of a clip that is in effect at a time of its source. */
export function changeFrame(o: Output, clip: Clip, t: number, frame: Frame | null): Output {
  const m = moveAt(clip, t);
  return m && frame ? changeMove(o, m.id, { frame }) : changeClip(o, clip.id, { frame });
}

/** Fit a recording to the frame: everything cut from it, or one clip when that has a fit of its own. */
export function changeFit(p: Project, output: string, clip: Clip, fit: Fit | null): Project {
  const set = fit && (fit.x || fit.y || fit.scale !== 1) ? fit : null;
  if (clip.fit) return changeOutput(p, output, (o) => changeClip(o, clip.id, { fit }));
  return { ...p, sources: p.sources.map((s) => (s.media_id === clip.media_id ? { ...s, fit: set } : s)) };
}

// ---------- what is pinned to the clips ----------

export const isPin = (end: Insert["end"] | null | undefined): end is Pin => !!end && typeof end === "object";
export const samePin = (a: Pin, b: Insert["end"]): boolean => isPin(b) && a.clip === b.clip && Math.abs(a.at - b.at) < 1e-6;

/** Change pinned moments. Everything that keeps its moment stays the same object. */
export function changePins(o: Output, change: (p: Pin, ends: boolean) => Pin): Output {
  return {
    ...o,
    inserts: o.inserts.map((x) => {
      const start = change(x.start, false);
      const end = isPin(x.end) ? change(x.end, true) : x.end;
      return start === x.start && end === x.end ? x : { ...x, start, end };
    }),
    effects: o.effects.map((e) => {
      const at = change(e.at, false);
      return at === e.at ? e : { ...e, at };
    }),
    tracks: o.tracks.map((t) => {
      const start = isPin(t.start) ? change(t.start, false) : t.start;
      const end = isPin(t.end) ? change(t.end, true) : t.end;
      return start === t.start && end === t.end ? t : { ...t, start, end };
    }),
  };
}

/** Put parts of a clip in its place: each pinned moment goes to the part that has it, or to the nearest one. */
function intoParts(o: Output, i: number, parts: Clip[]): Output {
  const { id } = o.clips[i];
  const holder = (at: number, ends: boolean) =>
    (ends ? parts.find((c) => at <= c.out_sec && at > c.in_sec) ?? [...parts].reverse().find((c) => c.in_sec < at)
      : parts.find((c) => at < c.out_sec)) ?? parts[ends ? 0 : parts.length - 1];
  const next = { ...o, clips: [...o.clips.slice(0, i), ...parts, ...o.clips.slice(i + 1)] };
  return changePins(next, (p, ends) => {
    const clip = p.clip === id ? holder(p.at, ends).id : p.clip;
    return clip === p.clip ? p : { ...p, clip };
  });
}

const movesIn = (o: Output, clip: string): Move[] => {
  const c = o.clips.find((x) => x.id === clip);
  return c ? onlySeen(c).moves : [];
};

/** The pinned moments of a clip and its moves, in the order `placePins` takes them back. */
export function pinsOf(o: Output, clip: string): { at: number; was?: Was | null }[] {
  const out: { at: number; was?: Was | null }[] = [];
  changePins(o, (p) => {
    if (p.clip === clip) out.push(p);
    return p;
  });
  return [...out, ...movesIn(o, clip)];
}

/** `was` is set when the place is a guess. */
export type Moment = { at: number; was: Was | null };
/** Somebody should look at it: a place of it is a guess, or was one before that was written down. */
const toCheck = (x: { check: boolean }, before: (Was | null | undefined)[], after: (Was | null | undefined)[]) =>
  after.some(Boolean) || (x.check && !before.some(Boolean));

/** Put another recording into a clip, and what is pinned to the clip where that recording has it.
 * Null: everything stays where it is. */
export function placePins(o: Output, clip: string, moments: Moment[] | null, change: (o: Output) => Output): Output {
  if (!moments) return change(o);
  const moves = movesIn(o, clip);
  const was = o.clips.find((c) => c.id === clip)!;
  let n = 0;
  const next = changePins(change(o), (p) => {
    const m = p.clip === clip ? moments[n++] : undefined;
    if (!m) return p;
    return { ...p, at: m.at, was: m.was };
  });
  const moved = moves.map((x) => {
    const m = moments[n++];
    return m ? { ...x, at: m.at, was: m.was, check: toCheck(x, [x.was], [m.was]) } : x;
  });
  return {
    ...next,
    clips: next.clips.map((c) => (c.id === clip ? { ...c, frame: onlySeen(was).frame, moves: moved } : c)),
    inserts: next.inserts.map((x, i) => {
      const guesses = (y: Insert) => [y.start.was, isPin(y.end) ? y.end.was : null];
      const check = toCheck(x, guesses(o.inserts[i]), guesses(x));
      return check === x.check ? x : { ...x, check };
    }),
    effects: next.effects.map((e, i) => {
      const check = toCheck(e, [o.effects[i].at.was], [e.at.was]);
      return check === e.check ? e : { ...e, check };
    }),
  };
}

const settled = (p: Pin): Pin => ({ ...p, was: null });
/** Somebody has looked, and the places are right. */
export const confirmPlace = (o: Output, id: string): Output => ({
  ...o,
  clips: o.clips.map((c) => (c.moves.some((m) => m.id === id) ? { ...c, moves: c.moves.map((m) => (m.id === id ? { ...m, check: false, was: null } : m)) } : c)),
  inserts: o.inserts.map((x) => (x.id === id ? { ...x, check: false, start: settled(x.start), end: isPin(x.end) ? settled(x.end) : x.end } : x)),
  effects: o.effects.map((e) => (e.id === id ? { ...e, check: false, at: settled(e.at) } : e)),
});

export const changeInsert = (o: Output, id: string, patch: Partial<Insert>): Output =>
  ({ ...o, inserts: o.inserts.map((x) => (x.id === id ? { ...x, ...patch } : x)) });
export const changeEffect = (o: Output, id: string, patch: Partial<Effect>): Output =>
  ({ ...o, effects: o.effects.map((e) => (e.id === id ? { ...e, ...patch } : e)) });
export const removeItem = (o: Output, id: string): Output =>
  ({
    ...o,
    clips: o.clips.map((c) => (c.moves.some((m) => m.id === id) ? { ...c, moves: c.moves.filter((m) => m.id !== id) } : c)),
    inserts: o.inserts.filter((x) => x.id !== id),
    effects: o.effects.filter((e) => e.id !== id),
  });

/** The same stretch of the same recording, give or take its edges. */
export function sameTake(a: Take, b: Take): boolean {
  const common = Math.min(a.out_sec, b.out_sec) - Math.max(a.in_sec, b.in_sec);
  return a.media_id === b.media_id && common > Math.min(a.out_sec - a.in_sec, b.out_sec - b.in_sec) / 2;
}

/** Put another recording in the place of a clip. The others are kept, and so are the frame and the volume. */
export function chooseTake(o: Output, id: string, take: Take, others: Take[]): Output {
  const bare = ({ media_id, in_sec, out_sec, fit }: Take): Take => ({ media_id, in_sec, out_sec, fit: fit ?? null });
  return changeClip(o, id, { ...bare(take), takes: others.map(bare) });
}

/** Put a newly drawn file in the place of the old one. A clip that showed all of it still does,
 * a trimmed one keeps its edges as far as the new file goes. */
export function redrawnClip(p: Project, outputId: string, clipId: string, old: Media, made: Media): Project {
  const next = changeOutput(p, outputId, (o) => {
    const c = o.clips.find((x) => x.id === clipId);
    if (!c) return o;
    if (c.in_sec < 0.05 && c.out_sec > old.duration - 0.05) return changeClip(o, clipId, { media_id: made.id, in_sec: 0, out_sec: made.duration });
    const long = c.out_sec - c.in_sec;
    const in_sec = c.in_sec < made.duration - MIN_CLIP ? c.in_sec : Math.max(0, made.duration - long);
    return changeClip(o, clipId, { media_id: made.id, in_sec, out_sec: Math.min(in_sec + long, made.duration) });
  });
  const source = p.sources.find((s) => s.media_id === old.id);
  if (!source || old.id === made.id) return next;
  const used = next.outputs.some((o) => o.clips.some((c) => c.media_id === old.id || c.takes.some((t) => t.media_id === old.id)));
  const known = p.sources.some((s) => s.media_id === made.id);
  return {
    ...next,
    sources: next.sources.flatMap((s) => (s !== source ? [s] : [...(used ? [s] : []), ...(known ? [] : [{ ...s, media_id: made.id }])])),
  };
}

const TARGET_LUFS = -16;

export function volumeFor(loudness: number | null | undefined): number {
  if (loudness == null) return 1;
  return Math.round(Math.min(4, Math.max(0.1, 10 ** ((TARGET_LUFS - loudness) / 20))) * 100) / 100;
}

export const evenOut = (o: Output, loudness: Record<string, number | null>): Output => ({
  ...o, even_volume: true, clips: o.clips.map((c) => ({ ...c, volume: volumeFor(loudness[c.media_id]) })),
});

export const changeTrack = (tracks: Track[], id: string, patch: Partial<Track>): Track[] =>
  tracks.map((t) => (t.id === id ? { ...t, ...patch } : t));

/** What tells a sound under the output from the others. The same file can be there more than once. */
export const keyOf = (t: Track): string => t.key ?? t.id;

export const changePiece = (tracks: Track[], key: string, patch: Partial<Track>): Track[] =>
  tracks.map((t) => (keyOf(t) === key ? { ...t, ...patch } : t));

export const addPiece = (o: Output, t: Track): Output =>
  ({ ...o, tracks: [...o.tracks, o.tracks.some((x) => keyOf(x) === keyOf(t)) ? { ...t, key: newId() } : t] });

/** Take a sound from under one output. Its words go when nothing else is made of the file. */
export function removePiece(p: Project, outputId: string, key: string): Project {
  const gone = p.outputs.find((o) => o.id === outputId)?.tracks.find((t) => keyOf(t) === key);
  if (!gone) return p;
  const outputs = p.outputs.map((o) => {
    if (o.id !== outputId) return o;
    const tracks = o.tracks.filter((t) => t !== gone);
    const silent = o.captions.track === gone.id && !tracks.some((t) => t.id === gone.id);
    return { ...o, tracks, loop: o.loop && tracks.length > 0, captions: silent ? { ...o.captions, track: "clips" } : o.captions };
  });
  const used = outputs.some((o) => o.tracks.some((t) => t.id === gone.id)) || p.sources.some((s) => s.linked_tracks.some((t) => t.id === gone.id));
  const { [gone.id]: _words, ...rest } = p.track_segments;
  return { ...p, outputs, track_segments: used ? p.track_segments : rest };
}

const movedBy = (list: Segment[], by: number): Segment[] =>
  list.map((s) => ({ ...s, start: s.start + by, end: s.end + by, words: s.words?.map((w) => ({ ...w, start: w.start + by, end: w.end + by })) }));

/** What a linked track says, in the time of its video. */
export const inVideoTime = (list: Segment[], offset: number): Segment[] => movedBy(list, -offset).filter((s) => s.start >= 0);

/** Sound of a separate microphone. In place of the camera's own when it is in time with it. */
export function linkMicrophone(p: Project, mediaId: string, track: Track, sure: boolean): Project {
  return {
    ...p, sources: p.sources.map((s) => (s.media_id === mediaId
      ? { ...s, volume: sure ? 0 : s.volume, linked_tracks: [...s.linked_tracks.filter((t) => t.id !== track.id), track] } : s)),
  };
}

/** Move a linked track against its video, with its words. */
export function shiftTrack(p: Project, trackId: string, offset: number): Project {
  const now = p.sources.flatMap((s) => s.linked_tracks).find((t) => t.id === trackId);
  const words = p.track_segments[trackId];
  if (!now) return p;
  return {
    ...p,
    sources: p.sources.map((s) => ({ ...s, linked_tracks: changeTrack(s.linked_tracks, trackId, { offset }) })),
    track_segments: words ? { ...p.track_segments, [trackId]: movedBy(words, now.offset - offset) } : p.track_segments,
  };
}

/** Put another file in the place of a track: a cleaned voice, or the recording it was made from. */
function swapTrack(p: Project, from: string, to: Partial<Track> & { id: string }): Project {
  const { [from]: words, ...rest } = p.track_segments;
  const swap = (tracks: Track[]) => changeTrack(tracks, from, to);
  return {
    ...p, track_segments: words ? { ...rest, [to.id]: words } : rest,
    sources: p.sources.map((s) => ({ ...s, linked_tracks: swap(s.linked_tracks), caption_track: s.caption_track === from ? to.id : s.caption_track })),
    outputs: p.outputs.map((o) => ({ ...o, tracks: swap(o.tracks), captions: o.captions.track === from ? { ...o.captions, track: to.id } : o.captions })),
  };
}

export const cleaned = (p: Project, track: string, made: string): Project => swapTrack(p, track, { id: made, raw: track });

/** The cleaned voice of a video takes the place of its sound. */
export const cleanedSource = (p: Project, mediaId: string, track: Track): Project => ({
  ...p, sources: p.sources.map((s) => (s.media_id === mediaId ? { ...s, volume: 0, linked_tracks: [...s.linked_tracks, { ...track, volume: s.volume, raw: "source" }] } : s)),
});

/** Back to the sound as it was recorded. */
export function recorded(p: Project, t: Track): Project {
  if (t.raw !== "source") return swapTrack(p, t.id, { id: t.raw!, raw: null });
  const back = removeTrack(p, t.id);
  return { ...back, sources: back.sources.map((s, i) => (p.sources[i].linked_tracks.some((x) => x.id === t.id) ? { ...s, volume: t.volume } : s)) };
}

/** Remove a track wherever it is, with its captions. */
export function removeTrack(p: Project, trackId: string): Project {
  const { [trackId]: _gone, ...track_segments } = p.track_segments;
  return {
    ...p, track_segments,
    sources: p.sources.map((s) => {
      const linked_tracks = s.linked_tracks.filter((t) => t.id !== trackId);
      return {
        ...s, linked_tracks, caption_track: s.caption_track === trackId ? "source" : s.caption_track,
        // The camera is heard again when nothing replaces it.
        volume: linked_tracks.length < s.linked_tracks.length && !linked_tracks.length ? 1 : s.volume,
      };
    }),
    outputs: p.outputs.map((o) => {
      const tracks = o.tracks.filter((t) => t.id !== trackId);
      return {
        ...o, tracks, loop: o.loop && tracks.length > 0,
        captions: o.captions.track === trackId ? { ...o.captions, track: "clips" } : o.captions,
      };
    }),
  };
}

// ---------- transcript ----------

/** New words of a segment. Words that stayed keep their times, the changed ones
 * share the time of those they replace. */
export function rewrite(s: Segment, text: string): Segment {
  const said = text.trim().split(/\s+/).filter(Boolean);
  const had = s.words ?? [];
  if (!had.length || !said.length) return { ...s, text: text.trim(), words: [] };
  let head = 0;
  while (head < Math.min(had.length, said.length) && had[head].text.trim() === said[head]) head++;
  let tail = 0;
  while (tail < Math.min(had.length, said.length) - head && had[had.length - 1 - tail].text.trim() === said[said.length - 1 - tail]) tail++;
  const old = had.slice(head, had.length - tail);
  const fresh = said.slice(head, said.length - tail);
  let words: Word[];
  if (old.length === fresh.length) {
    words = fresh.map((t, i) => ({ ...old[i], text: t }));
  } else {
    const from = old[0]?.start ?? had[head - 1]?.end ?? s.start;
    const to = old[old.length - 1]?.end ?? had[had.length - tail]?.start ?? s.end;
    const step = Math.max(0, to - from) / Math.max(1, fresh.length);
    words = fresh.map((t, i) => ({ text: t, start: from + i * step, end: from + (i + 1) * step }));
  }
  return { ...s, text: said.join(" "), words: [...had.slice(0, head), ...words, ...had.slice(had.length - tail)] };
}

export function splitSegment(list: Segment[], index: number, at: number): Segment[] {
  const s = list[index];
  if (!s || at <= s.start + 0.02 || at >= s.end - 0.02) return list;
  let words = s.words ?? [];
  if (!words.length) {
    const parts = s.text.trim().split(/\s+/);
    const step = (s.end - s.start) / parts.length;
    words = parts.map((text, i) => ({ text, start: s.start + i * step, end: s.start + (i + 1) * step }));
  }
  const left = words.filter((w) => (w.start + w.end) / 2 < at);
  const right = words.filter((w) => (w.start + w.end) / 2 >= at);
  if (!left.length || !right.length) return list;
  const join = (w: Word[]) => w.map((x) => x.text).join(" ");
  return [
    ...list.slice(0, index),
    { start: s.start, end: at, text: join(left), words: left.map((w) => ({ ...w, end: Math.min(w.end, at) })) },
    { start: at, end: s.end, text: join(right), words: right.map((w) => ({ ...w, start: Math.max(w.start, at) })) },
    ...list.slice(index + 1),
  ];
}

/** Move the edges of a segment; its words stay inside. */
export function retime(s: Segment, start: number, end: number): Segment {
  if (end <= start) return s;
  const clamp = (t: number) => Math.min(Math.max(t, start), end);
  return { ...s, start, end, words: (s.words ?? []).map((w) => ({ ...w, start: clamp(w.start), end: clamp(w.end) })) };
}

/** Times an edge can snap to: starts and ends of words, near the given time. */
export function snapToWords(list: Segment[], t: number, within: number): number {
  let best = t;
  let distance = within;
  for (const s of list) {
    if (s.end < t - 5 || s.start > t + 5) continue;
    for (const w of s.words?.length ? s.words : [s]) {
      for (const edge of [w.start, w.end]) {
        if (Math.abs(edge - t) < distance) {
          distance = Math.abs(edge - t);
          best = edge;
        }
      }
    }
  }
  return best;
}

