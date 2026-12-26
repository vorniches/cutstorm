import { useEffect, useState } from "react";
import { CaptionText } from "../captions/CaptionBox";
import type { AspectPreset, CanvasConfig, Style } from "../captions/types";
import { CATEGORY_LABEL, fontsByCategory, useFontStore } from "../fonts";
import { cleanVoice, findOffset, getLoudness, transcribeTrack, uploadTrack } from "../project/api";
import { speechSettings, useUploads } from "../project/media";
import { addPiece, applyLook, cleaned, cleanedSource, changeClip, changeFrame, changePiece, changeTrack, defaultStyle, evenOut, inVideoTime, isPin, keyOf, linkMicrophone, recorded, removePiece, removeTrack, shiftTrack } from "../project/ops";
import { currentOutput, edit, editOutput, gesture, notify, report, set, useEditor } from "../project/store";
import { frameOf, outputFps, pinAt, placeTracks, targetSize } from "../project/timeline";
import { keepSettings, useSettings } from "../project/settings";
import { newId, type Clip, type Frame, type Look, type Media, type Move, type Output, type Track } from "../project/types";
import { chooseSound, chosenClip, chosenFrame, pausesOf, removePauses, seekArrival } from "./actions";
import { Moves } from "./Moves";
import { usePlaced } from "./Stage";
import { usePlayer } from "../project/player";
import { Choice, clock, Colour, FileButton, Icon, More, Slider, Toggle } from "./ui";

/** Changes made without letting go of a slider are one step of undo. */
export function OneStep({ children, className }: { children: React.ReactNode; className?: string }) {
  const start = () => {
    const done = gesture();
    const end = () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      // The change event of a slider comes after pointerup.
      setTimeout(done);
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };
  return (
    <div className={className} onPointerDown={(e) => (e.target as HTMLElement).matches('input[type="range"]') && start()}>{children}</div>
  );
}

const LOOKS: [string, Partial<Style>][] = [
  ["Bold", {}],
  ["Clean", { font_family: "Montserrat", font_size: 60, bold: true, outline_width: 0, shadow_offset: 3, active_word_color: "#7CE0FF" }],
  ["Box", { font_family: "Inter", font_size: 54, bold: true, outline_width: 0, shadow_offset: 0, bg_opacity: 0.85, bg_padding: 20, bg_radius: 16, bg_fit: true, mode: "phrase" }],
  ["Loud", { font_size: 104, uppercase: true, words_per_chunk: 1, mode: "word", outline_width: 7 }],
  ["Paper", { font_family: "Inter", font_size: 54, bold: true, outline_width: 0, shadow_offset: 0, text_color: "#111111", active_word_color: "#D9480F", bg_color: "#FFFFFF", bg_opacity: 1, bg_padding: 18, bg_radius: 8, bg_fit: true }],
  ["Quiet", { font_family: "Inter", font_size: 44, outline_width: 2, shadow_offset: 0, mode: "phrase" }],
];
const SAMPLE = [{ start: 0, end: 3, text: "Your words", words: [{ start: 0, end: 1, text: "Your" }, { start: 1, end: 3, text: "words" }] }];

export function CaptionsPanel() {
  const output = useEditor(currentOutput)!;
  const project = useEditor((s) => s.project)!;
  const fonts = useFontStore((s) => s.fonts);
  const { captions } = output;
  const { style } = captions;
  const change = (patch: Partial<Style>) => editOutput((o) => ({ ...o, captions: { ...o.captions, style: { ...o.captions.style, ...patch } } }));
  const has = (family: string) => fonts.some((f) => f.family === family);
  const tracks = output.tracks.filter((t) => project.track_segments[t.id]?.length);
  const own = output.clips.map((c) => project.sources.find((s) => s.media_id === c.media_id)).find((s) => s?.linked_tracks.some((t) => project.track_segments[t.id]?.length));
  return (
    <OneStep className="stack">
      <Toggle label="Show captions" value={captions.enabled} id="use-subs-toggle" onChange={(enabled) => editOutput((o) => ({ ...o, captions: { ...o.captions, enabled } }))} />
      {captions.enabled && <>
        <div className="looks">
          {LOOKS.map(([name, look]) => {
            const full = { ...defaultStyle, ...look };
            const usable = has(full.font_family) ? full : { ...full, font_family: defaultStyle.font_family };
            const { mode: _m, ...same } = usable;
            const active = Object.entries(same).every(([k, v]) => (style[k as keyof Style] ?? false) === v);
            return (
              <button key={name} type="button" className={`look${active ? " active" : ""}`} onClick={() => change(usable)} data-testid={`look-${name}`}>
                <div className="look-sample"><div><CaptionText segments={SAMPLE} style={usable} time={1.5} still /></div></div>
                <span>{name}</span>
              </button>
            );
          })}
        </div>
        <Choice id="mode" value={style.mode} onChange={(mode) => change({ mode })} options={[["karaoke", "Highlight"], ["word", "By words"], ["phrase", "Sentence"]]} />
        <Slider label="Size" id="style-font-size" value={style.font_size} min={16} max={200} step={1} onChange={(font_size) => change({ font_size })} />
        <div className="colours">
          <Colour label="Text" id="style-text-color" value={style.text_color} onChange={(text_color) => change({ text_color })} />
          {style.mode === "karaoke" && <Colour label="Spoken word" id="style-active-word-color" value={style.active_word_color} onChange={(active_word_color) => change({ active_word_color })} />}
          <Colour label="Outline" id="style-outline-color" value={style.outline_color} onChange={(outline_color) => change({ outline_color })} />
        </div>
        {style.mode !== "phrase" && <Slider label="Words at a time" id="style-words-per-chunk" value={style.words_per_chunk} min={1} max={12} step={1} onChange={(words_per_chunk) => change({ words_per_chunk })} />}
        {(tracks.length > 0 || own) && (
          <label>Words come from
            <select data-testid="caption-track"
              value={captions.track !== "clips" ? captions.track : own && own.caption_track !== "source" ? own.caption_track : "clips"}
              onChange={(e) => chooseTrack(e.target.value, output)}>
              <option value="clips">The video</option>
              {own?.linked_tracks.filter((t) => project.track_segments[t.id]?.length).map((t) => <option key={t.id} value={t.id}>{t.name ?? "Track"}</option>)}
              {tracks.map((t) => <option key={t.id} value={t.id}>{t.name ?? "Track"}</option>)}
            </select>
          </label>
        )}
        <More>
          <label>Font
            <select value={style.font_family} style={{ fontFamily: `"${style.font_family}"` }} onChange={(e) => change({ font_family: e.target.value })} data-testid="style-font-family">
              {!has(style.font_family) && <option>{style.font_family}</option>}
              {fontsByCategory(fonts).map((g) => (
                <optgroup key={g.category} label={CATEGORY_LABEL[g.category]}>{g.items.map((f) => <option key={f.family} style={{ fontFamily: `"${f.family}"` }}>{f.family}</option>)}</optgroup>
              ))}
            </select>
          </label>
          <Toggle label="Bold" id="style-bold" value={style.bold} onChange={(bold) => change({ bold })} />
          <Toggle label="Italic" id="style-italic" value={style.italic} onChange={(italic) => change({ italic })} />
          <Toggle label="Capitals" id="style-uppercase" value={style.uppercase} onChange={(uppercase) => change({ uppercase })} />
          <Choice id="style-alignment" value={style.alignment} onChange={(alignment) => change({ alignment })} options={[["left", "Left"], ["center", "Centre"], ["right", "Right"]]} />
          <Slider label="Outline" id="style-outline-width" value={style.outline_width} min={0} max={10} step={1} onChange={(outline_width) => change({ outline_width })} />
          <Slider label="Shadow" id="style-shadow-offset" value={style.shadow_offset} min={0} max={20} step={1} onChange={(shadow_offset) => change({ shadow_offset })} />
          <Slider label="Background" id="style-bg-opacity" value={style.bg_opacity} min={0} max={1} step={0.05} show={`${Math.round(style.bg_opacity * 100)} %`} onChange={(bg_opacity) => change({ bg_opacity })} />
          <Slider label="Background padding" id="style-bg-padding" value={style.bg_padding} min={0} max={40} step={1} onChange={(bg_padding) => change({ bg_padding })} />
          <Slider label="Background corners" id="style-bg-radius" value={style.bg_radius} min={0} max={40} step={1} onChange={(bg_radius) => change({ bg_radius })} />
          <Toggle label="Background as wide as the words" id="style-bg-fit" value={!!style.bg_fit} onChange={(bg_fit) => change({ bg_fit })} />
          <div className="colours">
            <Colour label="Shadow" id="style-shadow-color" value={style.shadow_color} onChange={(shadow_color) => change({ shadow_color })} />
            <Colour label="Background" id="style-bg-color" value={style.bg_color} onChange={(bg_color) => change({ bg_color })} />
          </div>
        </More>
        <p className="hint">Drag the captions in the video to move them, or their corners to resize the box.</p>
      </>}
      <SameForAll />
    </OneStep>
  );
}

function chooseTrack(id: string, output: Output): void {
  if (output.tracks.some((t) => t.id === id)) {
    editOutput((o) => ({ ...o, captions: { ...o.captions, track: id } }));
    return;
  }
  const used = new Set(output.clips.map((c) => c.media_id));
  edit((p) => ({
    ...p,
    sources: p.sources.map((s) => (used.has(s.media_id) ? { ...s, caption_track: s.linked_tracks.some((t) => t.id === id) ? id : "source" } : s)),
    outputs: p.outputs.map((o) => (o.id === output.id ? { ...o, captions: { ...o.captions, track: "clips" } } : o)),
  }));
}

function SameForAll() {
  const output = useEditor(currentOutput)!;
  const many = useEditor((s) => s.project!.outputs.length > 1);
  const usual = useSettings((s) => s.look);
  const look: Look = { canvas: output.canvas, captions: { ...output.captions, track: "clips" }, watermark: output.watermark };
  return (
    <div className="stack">
      {many && <button type="button" className="wide" data-testid="apply-to-all" onClick={() => {
        edit((p) => applyLook(p, output.id));
        notify("All videos of this project now have this format and these captions.");
      }}>Use this format and captions for all videos</button>}
      <button type="button" className="wide" data-testid="keep-look" disabled={same(usual, look)} onClick={() => {
        keepSettings({ look });
        notify("New projects will start with this format, these captions and this choice of the mark.");
      }}>{same(usual, look) ? "New projects start like this" : "Start new projects like this"}</button>
    </div>
  );
}

/** Equal whatever the order of the keys: one of them has been on the server. */
function same(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((k) => same((a as any)[k], (b as any)[k]));
}

const SHAPES: [AspectPreset | "custom", string][] = [["9:16", "9:16"], ["4:5", "4:5"], ["1:1", "1:1"], ["16:9", "16:9"], ["source", "Original"], ["custom", "Crop"]];

export function FramePanel() {
  const output = useEditor(currentOutput)!;
  const media = useEditor((s) => s.media);
  useEditor((s) => s.clipId);
  usePlayer((s) => Math.floor(s.time * 4)); // the clip under the playhead
  const { canvas } = output;
  const chosen = chosenFrame();
  const clip = chosen?.clip;
  const m = clip ? media[clip.media_id] : null;
  const first = media[output.clips[0]?.media_id];
  const target = targetSize(canvas, first ?? undefined);
  const change = (patch: Partial<CanvasConfig>) => editOutput((o) => ({ ...o, canvas: { ...o.canvas, ...patch } }));
  const crop = canvas.custom;
  return (
    <OneStep className="stack">
      <Choice id="canvas-preset" value={canvas.mode === "custom" ? "custom" : canvas.preset}
        options={first?.is_audio_only ? SHAPES.slice(0, 4) : SHAPES}
        onChange={(v) => change(v === "custom" ? { mode: "custom" } : { mode: "preset", preset: v })} />
      {canvas.mode === "custom" && !first?.is_audio_only && <>
        <p className="hint">Drag the rectangle in the video. The export will be {target[0]}×{target[1]}.</p>
        <div className="row">
          <button type="button" onClick={() => change({ custom: { x_pct: 0, y_pct: 0, w_pct: 100, h_pct: 100 } })} data-testid="custom-reset">Whole picture</button>
          <button type="button" onClick={() => change({ custom: { ...crop, x_pct: (100 - crop.w_pct) / 2, y_pct: (100 - crop.h_pct) / 2 } })}>Centre it</button>
        </div>
        <More title="Exact numbers">
          <div className="pair-fields">
            {([["x_pct", "Left", "w_pct"], ["y_pct", "Top", "h_pct"], ["w_pct", "Width", "x_pct"], ["h_pct", "Height", "y_pct"]] as const).map(([key, label, other]) => (
              <label key={key}>{label}, %
                <input type="number" min={0} max={100} step={0.1} key={crop[key]} defaultValue={+crop[key].toFixed(2)} data-testid={`custom-${key[0]}`}
                  onBlur={(e) => {
                    const v = Math.min(Math.max(Number(e.target.value), key[0] === "w" || key[0] === "h" ? 5 : 0), 100 - crop[other]);
                    if (Math.abs(v - crop[key]) > 0.005) change({ custom: { ...crop, [key]: v } });
                  }} />
              </label>
            ))}
          </div>
        </More>
      </>}
      {canvas.mode !== "custom" && chosen && m && !m.is_audio_only && <>
        <ClipFrame {...chosen} m={m} output={output} target={target} />
        <Moves {...chosen} />
      </>}
      <Colour label="Background" id="bg-color-picker" value={canvas.bg_color} onChange={(bg_color) => change({ bg_color })} />
      {first?.is_audio_only && (
        <div className="row">
          {([["#00B140", "Green"], ["#0047BB", "Blue"], ["#000000", "Black"], ["#FFFFFF", "White"]] as const).map(([c, name]) => (
            <button key={c} type="button" onClick={() => change({ bg_color: c })} data-testid={`bg-color-preset-${name.toLowerCase()}`}>{name}</button>
          ))}
        </div>
      )}
      <Toggle label="Cut/Storm mark in the corner" id="watermark-toggle" value={output.watermark} onChange={(watermark) => editOutput((o) => ({ ...o, watermark }))} />
      <SameForAll />
    </OneStep>
  );
}

function ClipFrame({ clip, at, move, m, output, target }: { clip: Clip; at: number; move?: Move; m: Media; output: Output; target: [number, number] }) {
  const f = move?.frame ?? frameOf(output.canvas, clip, m, target);
  const change = (patch: Partial<Frame>) => {
    seekArrival();
    editOutput((o) => changeFrame(o, clip, at, { ...f, ...patch }));
  };
  return <>
    <Choice id="frame-mode" value={f.mode} onChange={(mode) => change({ mode, zoom: 1, x: 50, y: 50 })} options={[["fill", "Fill the frame"], ["fit", "Show everything"]]} />
    <Slider label="Zoom" id="frame-zoom" value={f.zoom} min={1} max={4} step={0.05} show={`${f.zoom.toFixed(2)}×`} onChange={(zoom) => change({ zoom })} />
    <p className="hint">Drag the video to move it inside the frame.</p>
    {!move && clip.frame && <div className="row">
      <button type="button" onClick={() => editOutput((o) => changeClip(o, clip.id, { frame: null }))}>Reset</button>
      {output.clips.length > 1 && (
        <button type="button" data-testid="frame-all" onClick={() => editOutput((o) => ({ ...o, clips: o.clips.map((c) => ({ ...c, frame: f })) }))}>Same for all clips</button>
      )}
    </div>}
  </>;
}

export function SoundPanel() {
  const output = useEditor(currentOutput)!;
  const project = useEditor((s) => s.project)!;
  const media = useEditor((s) => s.media);
  useEditor((s) => s.clipId);
  usePlayer((s) => Math.floor(s.time * 4));
  const uploads = useUploads();
  const placed = usePlaced();
  const [busy, setBusy] = useState<string | null>(null);
  const clip = chosenClip();
  const pct = (v: number) => `${Math.round(v * 100)} %`;
  const source = clip && project.sources.find((s) => s.media_id === clip.media_id);
  const linked = project.sources.filter((s) => output.clips.some((c) => c.media_id === s.media_id)).flatMap((s) => s.linked_tracks);

  const itemId = useEditor((s) => s.itemId);
  useEffect(() => document.querySelector(".track.chosen")?.scrollIntoView({ block: "nearest" }), [itemId]);

  const setTrack = (t: Track, patch: Partial<Track>) => {
    if (!linked.includes(t)) return editOutput((o) => ({ ...o, tracks: changePiece(o.tracks, keyOf(t), patch) }), output.id);
    edit((p) => ({ ...p, sources: p.sources.map((s) => ({ ...s, linked_tracks: changeTrack(s.linked_tracks, t.id, patch) })) }));
  };
  const again = (t: Track) => {
    const start = pinAt(placed, usePlayer.getState().time);
    const key = newId();
    editOutput((o) => ({ ...o, tracks: [...o.tracks, { ...t, key, start, end: null, in_sec: 0 }] }), output.id);
    chooseSound(key);
  };
  const add = async (files: File[]) => {
    setBusy("Adding the sound");
    try {
      for (const file of files) {
        const track = await uploadTrack(file);
        editOutput((o) => addPiece(o, track), output.id);
      }
    } catch (err) {
      report(err);
    }
    setBusy(null);
  };
  const microphone = async ([file]: File[], id: string) => {
    setBusy("Matching it with the camera by sound");
    try {
      const track = await uploadTrack(file);
      const { offset, sure } = await findOffset(id, track.id);
      edit((p) => linkMicrophone(p, id, { ...track, offset }, sure));
      notify(sure ? "The microphone is in time with the video and replaces its sound." : "The two do not sound alike, so both are on. Set where the microphone starts by hand.");
    } catch (err) {
      report(err);
    }
    setBusy(null);
  };
  const words = async (t: Track) => {
    setBusy(`Recognising speech in ${t.name ?? "the track"}`);
    try {
      const { language, model } = speechSettings();
      const segments = inVideoTime(await transcribeTrack(t.id, language, model), t.offset);
      edit((p) => ({ ...p, track_segments: { ...p.track_segments, [t.id]: segments } }));
      const now = currentOutput(useEditor.getState());
      if (now?.id === output.id) chooseTrack(t.id, now);
    } catch (err) {
      report(err);
    }
    setBusy(null);
  };
  const clean = async (id: string, name: string | null, source: boolean) => {
    setBusy("Cleaning the voice");
    try {
      const { extra_audio_id, duration } = await cleanVoice(id);
      edit((p) => (source ? cleanedSource(p, id, { id: extra_audio_id, name: `${name ?? "Video"}, cleaned`, duration, volume: 1, offset: 0 }) : cleaned(p, id, extra_audio_id)));
    } catch (err) {
      report(err);
    }
    setBusy(null);
  };
  const even = async (on: boolean) => {
    if (!on) return editOutput((o) => ({ ...o, even_volume: false, clips: o.clips.map((c) => ({ ...c, volume: 1 })) }));
    setBusy("Measuring the volume");
    const ids = [...new Set(output.clips.map((c) => c.media_id))];
    const found = await Promise.all(ids.map((id) => getLoudness(id).catch(() => null)));
    editOutput((o) => evenOut(o, Object.fromEntries(ids.map((id, i) => [id, found[i]]))), output.id);
    setBusy(null);
  };

  return (
    <OneStep className="stack">
      {output.clips.length > 1 && <Toggle label="Even out volume" hint="Makes all clips equally loud" id="even-volume" value={output.even_volume} onChange={(v) => void even(v)} disabled={!!busy} />}
      <Loud id="video" name="the video" muted={!!output.source_muted} mute={(source_muted) => editOutput((o) => ({ ...o, source_muted }))}>
        <Slider label={output.clips.length > 1 ? "All clips" : "Sound of the video"} id="source-volume" value={output.source_volume} min={0} max={2} step={0.05} show={pct(output.source_volume)}
          onChange={(source_volume) => editOutput((o) => ({ ...o, source_volume }))} />
      </Loud>
      {clip && output.clips.length > 1 && (
        <Slider label={`This clip, ${media[clip.media_id]?.name ?? ""}`} id="clip-volume" value={clip.volume} min={0} max={4} step={0.05} show={pct(clip.volume)}
          onChange={(volume) => editOutput((o) => changeClip(o, clip.id, { volume }))} />
      )}
      {[...linked, ...output.tracks].map((t) => (
        <div className={`track${keyOf(t) === itemId ? " chosen" : ""}`} key={keyOf(t)} data-testid="track">
          <Loud id={keyOf(t)} name={t.name ?? "this sound"} muted={!!t.muted} mute={(muted) => setTrack(t, { muted })}>
            <Slider label={t.name ?? "Track"} id={`track-volume-${keyOf(t)}`} value={t.volume} min={0} max={2} step={0.05} show={pct(t.volume)} onChange={(volume) => setTrack(t, { volume })} />
          </Loud>
          {linked.includes(t) && (
            <label className="start-at">Starts in the video at, s
              <input type="number" step={0.01} key={t.offset} defaultValue={(-t.offset).toFixed(3).replace(/0$/, "")} data-testid="track-start"
                onBlur={(e) => {
                  const offset = -Number(e.target.value);
                  if (Math.abs(offset - t.offset) > 0.0005) edit((p) => shiftTrack(p, t.id, offset));
                }} />
            </label>
          )}
          {!linked.includes(t) && <TrackPlace t={t} change={(patch) => setTrack(t, patch)} />}
          {(linked.includes(t) || t.role === "voice" || t.raw) && (
            <Toggle label="Clean the voice" hint="Less noise and rumble, even in level" id="track-clean" value={!!t.raw} disabled={!!busy}
              onChange={(on) => (on ? void clean(t.id, t.name, false) : edit((p) => recorded(p, t)))} />
          )}
          <div className="row">
            <button type="button" onClick={() => void words(t)} disabled={!!busy} data-testid="track-words">{project.track_segments[t.id]?.length ? "Recognise again" : "Captions from it"}</button>
            {!linked.includes(t) && <button type="button" onClick={() => again(t)} disabled={!placed.length} data-testid="track-again"><Icon name="copy" size={16} />Again here</button>}
            <button type="button" onClick={() => edit((p) => (linked.includes(t) ? removeTrack(p, t.id) : removePiece(p, output.id, keyOf(t))))} data-testid="track-remove"><Icon name="trash" size={16} />Remove</button>
          </div>
        </div>
      ))}
      {source && source.linked_tracks.length > 0 && media[source.media_id]?.has_audio && (
        <Toggle label="Sound of the camera" id="camera-sound" value={source.volume > 0}
          onChange={(on) => edit((p) => ({ ...p, sources: p.sources.map((s) => (s.media_id === source.media_id ? { ...s, volume: on ? 1 : 0 } : s)) }))} />
      )}
      {source && !source.linked_tracks.length && media[source.media_id]?.has_audio && !(source.media_id in uploads) && (
        <Toggle label="Clean the voice" hint={`Less noise and rumble in ${media[source.media_id]!.name ?? "the video"}, even in level`} id="source-clean" value={false} disabled={!!busy}
          onChange={() => void clean(source.media_id, media[source.media_id]!.name, true)} />
      )}
      {source && !source.linked_tracks.length && media[source.media_id] && !media[source.media_id]!.is_audio_only && !(source.media_id in uploads) && (
        <FileButton id="add-microphone" className="wide" accept="audio/*,.webm" multiple={false} onFiles={(f) => void microphone(f, source.media_id)}><Icon name="plus" size={16} />Add sound from a separate microphone</FileButton>
      )}
      <FileButton id="add-track" className="wide" accept="audio/*" onFiles={(f) => void add(f)}><Icon name="plus" size={16} />Add music or voice</FileButton>
      {output.tracks.length > 0 && output.clips.length === 1 && !linked.length && !output.inserts.length && !output.effects.length && (
        <Toggle label="Repeat the clip" hint={`Until ${output.tracks[0].name ?? "the track"} ends, at ${clock(output.tracks[0].duration ?? 0)}`} id="loop-toggle"
          value={output.loop} onChange={(loop) => editOutput((o) => ({ ...o, loop }))} />
      )}
      <Toggle label="Loudness for YouTube" hint="The export is brought to -14 LUFS. The preview keeps its own level." id="loudness" value={output.loudness != null}
        onChange={(on) => editOutput((o) => ({ ...o, loudness: on ? -14 : null }))} />
      {busy && <p className="hint" role="status">{busy}…</p>}
    </OneStep>
  );
}

const DUCK = 12;

/** Beside a volume: mute it, in the export too, or listen to nothing else for a while. */
function Loud({ id, name, muted, mute, children }: { id: string; name: string; muted: boolean; mute: (on: boolean) => void; children: React.ReactNode }) {
  const only = usePlayer((s) => s.solo === id);
  const off = muted ? `Turn on ${name}` : `Mute ${name}, in the export too`;
  const alone = only ? "Hear everything" : `Hear only ${name}. The export stays as it is`;
  return (
    <div className="loud">
      {children}
      <button type="button" className={`icon${muted ? " on" : ""}`} aria-pressed={muted} aria-label={off} title={off} onClick={() => mute(!muted)} data-testid={id === "video" ? "video-mute" : "track-mute"}><Icon name={muted ? "muted" : "sound"} size={16} /></button>
      <button type="button" className={`icon${only ? " on" : ""}`} aria-pressed={only} aria-label={alone} title={alone} onClick={() => usePlayer.setState({ solo: only ? null : id })} data-testid={id === "video" ? "video-only" : "track-only"}><Icon name="only" size={16} /></button>
    </div>
  );
}

/** When a sound under the clips is heard, and how it goes with the voice. */
function TrackPlace({ t, change }: { t: Track; change: (patch: Partial<Track>) => void }) {
  const placed = usePlaced();
  const output = useEditor(currentOutput)!;
  const media = useEditor((s) => s.media);
  const [heard] = placeTracks(placed, outputFps(output.clips, media as Record<string, Media>), [t]);
  const here = (ends: boolean) => pinAt(placed, usePlayer.getState().time, ends);
  const sec = (v: number) => `${v.toFixed(1)} s`;
  const music = t.role === "music";
  return (
    <>
      <Choice id="track-role" value={t.role ?? null} options={[["music", "Music"], ["voice", "Voice"]] as const}
        onChange={(role) => change(role === "music" ? { role, duck: t.duck || DUCK } : { role, duck: 0 })} />
      {music && (
        <Slider label="Quieter under the voice by" id="track-duck" value={t.duck ?? 0} min={0} max={30} step={1} show={`${t.duck ?? 0} dB`} onChange={(duck) => change({ duck })} />
      )}
      <div className="row">
        <button type="button" disabled={!placed.length} onClick={() => change({ start: here(false) })} data-testid="track-from-here">Start here</button>
        <button type="button" disabled={!placed.length} onClick={() => change({ end: here(true) })} data-testid="track-to-here">End here</button>
      </div>
      <p className="hint" data-testid="track-heard">
        {heard ? `Heard from ${clock(heard.start)} to ${clock(heard.end)}` : "Not heard: it ends before it starts"}
        {(isPin(t.start) || !!t.start || t.end != null) && <button type="button" onClick={() => change({ start: 0, end: null })} data-testid="track-all">Under everything</button>}
      </p>
      <More title="Fades and repeat">
        <Slider label="Fades in" id="track-fade-in" value={t.fade_in ?? 0} min={0} max={10} step={0.1} show={sec(t.fade_in ?? 0)} onChange={(fade_in) => change({ fade_in })} />
        <Slider label="Fades out" id="track-fade-out" value={t.fade_out ?? 0} min={0} max={10} step={0.1} show={sec(t.fade_out ?? 0)} onChange={(fade_out) => change({ fade_out })} />
        {!!t.duration && <Slider label="Skip at its beginning" id="track-skip" value={t.in_sec ?? 0} min={0} max={Math.max(0, Math.floor(t.duration - 1))} step={0.5} show={sec(t.in_sec ?? 0)} onChange={(in_sec) => change({ in_sec })} />}
        <Toggle label="Begin again when it is over" id="track-loop" value={!!t.loop} onChange={(loop) => change({ loop })} />
      </More>
    </>
  );
}

export function PausesPanel() {
  const output = useEditor(currentOutput)!;
  const clipId = useEditor((s) => s.clipId);
  const clip = output.clips.find((c) => c.id === clipId) ?? chosenClip();
  const [threshold, setThreshold] = useState(useSettings.getState().pauses.threshold_sec);
  const [padding, setPadding] = useState(useSettings.getState().pauses.padding_sec);
  const [keep, setKeep] = useState<[number, number][] | null>(null);
  const key = clip ? `${clip.id} ${clip.in_sec} ${clip.out_sec}` : "";
  useEffect(() => {
    if (!clip) return;
    let live = true;
    const t = setTimeout(() => void pausesOf(clip, threshold, padding).then((k) => live && setKeep(k)).catch(report), 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, threshold, padding]);
  if (!clip) return null;
  const left = keep?.reduce((sum, [a, b]) => sum + b - a, 0) ?? 0;
  const gone = clip.out_sec - clip.in_sec - left;
  const nothing = !keep || gone < 0.05;
  return (
    <div className="stack">
      <Slider label="Cut pauses longer than" id="trim-threshold" value={threshold} min={0.1} max={2} step={0.05} show={`${threshold.toFixed(2)} s`} onChange={setThreshold} />
      <Slider label="Leave around words" id="trim-padding" value={padding} min={0} max={0.5} step={0.01} show={`${padding.toFixed(2)} s`} onChange={setPadding} />
      <button type="button" className="primary wide" disabled={nothing} data-testid="remove-pauses" onClick={() => {
        keepSettings({ pauses: { threshold_sec: threshold, padding_sec: padding } });
        removePauses(clip, keep!);
      }}>
        {!keep ? "Looking for pauses…" : nothing ? "No such pauses" : `Remove ${gone.toFixed(1)} s of pauses`}
      </button>
    </div>
  );
}

export const closePanel = () => set({ panel: null });
