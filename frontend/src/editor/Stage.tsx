/** The video, with its captions where the export will put them. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { boxStyle, CaptionText, segmentAt } from "../captions/CaptionBox";
import type { CustomCrop, Position, Size } from "../captions/types";
import { player, usePlayer } from "../project/player";
import { useSpoken } from "../project/spoken";
import { useUploads } from "../project/media";
import { currentOutput, editOutput, set, useEditor } from "../project/store";
import { changeFrame } from "../project/ops";
import { frameOf, outputCaptions, placeOutput, pictureOf, targetSize, type Placed, type ShownSegment } from "../project/timeline";
import type { Clip, Media, Output } from "../project/types";
import { chosenFrame, seekArrival } from "./actions";
import { follow } from "./follow";
import { InsertLayer, InsertMover, useLayer } from "./Inserts";
import { FitLayer } from "./Fit";
import { LiveFrame } from "./Live";
import { Watermark } from "./Watermark";
import { clock, Icon } from "./ui";

export function wholeSource(m: Media): Placed[] {
  const clip: Clip = { id: "source", media_id: m.id, in_sec: 0, out_sec: m.duration, volume: 1, frame: null, moves: [], takes: [] };
  return [{ clip, firstFrame: 0, frames: 0, start: 0, end: m.duration }];
}

const SOURCE_CANVAS = { mode: "preset", preset: "source", crop_anchor: "center", custom: { x_pct: 0, y_pct: 0, w_pct: 100, h_pct: 100 }, bg_color: "#000000" } as const;

export function usePlaced(): Placed[] {
  const output = useEditor(currentOutput);
  const media = useEditor((s) => s.media);
  const source = useEditor((s) => (s.view === "cut" && s.sourceId ? s.media[s.sourceId] : null));
  const view = useEditor((s) => s.view);
  return useMemo(
    () => (view === "cut" ? (source ? wholeSource(source) : []) : output ? placeOutput(output, media as Record<string, Media>) : []),
    [view, source, output, media],
  );
}

export function Stage() {
  const project = useEditor((s) => s.project)!;
  const media = useEditor((s) => s.media);
  const transcripts = useEditor((s) => s.transcripts);
  const view = useEditor((s) => s.view);
  const panel = useEditor((s) => s.panel);
  const output = useEditor(currentOutput);
  const uploads = useUploads();
  const placed = usePlaced();
  const cutting = view === "cut";
  const { inserts, effects, heard } = useLayer(cutting ? null : output, placed);
  const cropping = !cutting && panel === "frame" && output?.canvas.mode === "custom";
  const canvas = cutting || cropping || !output ? { ...SOURCE_CANVAS, bg_color: placed[0] && media[placed[0].clip.media_id]?.is_audio_only ? "#00B140" : output?.canvas.bg_color ?? "#000000" } : output.canvas;

  const frame = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = frame.current!;
    const watch = new ResizeObserver(() => setRoom({ w: el.clientWidth, h: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => player.attach(picture.current!), []);

  const sources = project.sources;
  const volume = cutting ? 1 : output?.source_volume;
  const canvasKey = JSON.stringify(canvas);
  const spoken = useSpoken(heard.some((h) => h.track.duck) ? [
    ...placed.filter((p) => media[p.clip.media_id]?.has_audio).map((p) => p.clip.media_id),
    ...sources.flatMap((s) => s.linked_tracks.map((t) => t.id)), ...heard.filter((h) => h.track.role === "voice").map((h) => h.track.id),
  ] : []);
  useEffect(() => {
    player.setPlan({ placed, media, sources, canvas, heard, sourceVolume: volume ?? 1, effects, inserts, spoken });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placed, media, sources, canvasKey, heard, volume, effects, inserts, spoken]);

  const first = placed[0] ? media[placed[0].clip.media_id] ?? undefined : undefined;
  const [tw, th] = targetSize(canvas, first);
  const scale = Math.min(room.w / tw, room.h / th) || 0;
  const shown = useMemo(
    () => (!cutting && output?.captions.enabled ? outputCaptions(project, output, transcripts, placed) : []),
    [cutting, project, output, transcripts, placed],
  );
  const absent = placed.length > 0 && !first;
  const sourceId = useEditor((s) => s.sourceId);
  const pending = sources.find((s) => (cutting ? s.media_id === sourceId : output?.clips.some((c) => c.media_id === s.media_id) && uploads[s.media_id]));

  return (
    <div className="stage-room" ref={frame} data-testid="stage">
      <div className="stage" style={{ width: tw * scale, height: th * scale, background: canvas.bg_color }} data-target={`${tw}x${th}`}>
        <div className="picture" ref={picture} />
        {!cutting && <LiveFrame placed={placed} canvas={canvas} target={[tw, th]} scale={scale} />}
        {!cutting && !cropping && <InsertLayer shown={inserts} target={[tw, th]} background={canvas.bg_color} />}
        <div className="touch" onClick={() => player.toggle()} data-testid="stage-touch" />
        {!cutting && panel === "frame" && !cropping && output && <Mover output={output} target={[tw, th]} scale={scale} />}
        {!cutting && panel === "fit" && <FitLayer canvas={canvas} target={[tw, th]} scale={scale} />}
        {!cutting && panel === "inserts" && <InsertMover shown={inserts} target={[tw, th]} scale={scale} />}
        {cropping && <Cropper crop={output!.canvas.custom} />}
        {!cropping && !cutting && output && (
          <div className="target" style={{ width: tw, height: th, transform: `scale(${scale})` }}>
            {output.captions.enabled && <Caption output={output} shown={shown} scale={scale} target={[tw, th]} />}
            {output.watermark && <Watermark />}
          </div>
        )}
        {(absent || (!placed.length && pending)) && (
          <p className="stage-note">
            {!pending || !uploads[pending.media_id] ? "This video is not on the computer any more."
              : uploads[pending.media_id].state === "lost" ? "The upload was interrupted. Choose the same file again and it goes on from there."
              : "Your browser cannot play this file. It will show up when the upload is finished."}
          </p>
        )}
      </div>
    </div>
  );
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

const CORNERS = [["tl", -1, -1], ["tr", 1, -1], ["bl", -1, 1], ["br", 1, 1]] as const;

function Caption({ output, shown, scale, target }: { output: Output; shown: ShownSegment[]; scale: number; target: [number, number] }) {
  const time = usePlayer((s) => s.time);
  const panel = useEditor((s) => s.panel);
  const { style, position, size } = output.captions;
  const place = (p: Position, s: Size) => editOutput((o) => ({ ...o, captions: { ...o.captions, position: p, size: s } }));
  const pct = (dx: number, dy: number) => [(dx / scale / target[0]) * 100, (dy / scale / target[1]) * 100];
  const seg = segmentAt(shown, time);
  const editing = panel === "captions";
  return (
    <div className={`overlay${editing ? " editing" : ""}`} style={{ ...boxStyle(position, size), pointerEvents: panel === "frame" ? "none" : undefined }} data-testid="subtitle-overlay"
      data-x={position.x_pct.toFixed(2)} data-y={position.y_pct.toFixed(2)}
      onPointerDown={(e) => follow(e, (dx, dy) => {
        const [x, y] = pct(dx, dy);
        place({ x_pct: clamp(position.x_pct + x, 0, 100 - size.w_pct), y_pct: clamp(position.y_pct + y, 0, 100 - size.h_pct) }, size);
      }, () => {
        if (!seg) return player.toggle();
        player.pause();
        set({ panel: "words" });
      })}>
      {editing && <div className="overlay-frame" style={{ borderWidth: 1.5 / scale }} />}
      <CaptionText segments={shown} style={style} time={time} />
      {editing && CORNERS.map(([name, sx, sy]) => (
        <div key={name} className={`overlay-handle ${name}`} style={{ transform: `translate(${sx * 50}%, ${sy * 50}%) scale(${1 / scale})` }}
          data-testid={`overlay-handle-${name}`}
          onPointerDown={(e) => follow(e, (dx, dy) => {
            const [x, y] = pct(dx, dy);
            const w = clamp(size.w_pct + sx * x, 5, sx > 0 ? 100 - position.x_pct : position.x_pct + size.w_pct);
            const h = clamp(size.h_pct + sy * y, 3, sy > 0 ? 100 - position.y_pct : position.y_pct + size.h_pct);
            place({
              x_pct: sx < 0 ? position.x_pct + size.w_pct - w : position.x_pct, y_pct: sy < 0 ? position.y_pct + size.h_pct - h : position.y_pct,
            }, { w_pct: w, h_pct: h });
          })} />
      ))}
    </div>
  );
}

/** Drag the picture inside the frame. */
function Mover({ output, target, scale }: { output: Output; target: [number, number]; scale: number }) {
  return (
    <div className="mover" data-testid="mover" onPointerDown={(e) => {
      const chosen = chosenFrame();
      const m = chosen && useEditor.getState().media[chosen.clip.media_id];
      if (!chosen || !m) return;
      const { clip, at, move } = chosen;
      const f = move?.frame ?? frameOf(output.canvas, clip, m, target);
      const { rect: [, , w, h] } = pictureOf(output.canvas, { ...clip, frame: f }, m, target);
      follow(e, (dx, dy) => {
        seekArrival();
        const x = w > target[0] + 1 ? clamp(f.x - (dx / scale / (w - target[0])) * 100, 0, 100) : f.x;
        const y = h > target[1] + 1 ? clamp(f.y - (dy / scale / (h - target[1])) * 100, 0, 100) : f.y;
        editOutput((o) => changeFrame(o, clip, at, { ...f, x, y }));
      }, () => player.toggle());
    }} />
  );
}

function Cropper({ crop }: { crop: CustomCrop }) {
  const el = useRef<HTMLDivElement>(null);
  const change = (custom: CustomCrop) => editOutput((o) => ({ ...o, canvas: { ...o.canvas, custom } }));
  const pct = (dx: number, dy: number) => {
    const r = el.current!.parentElement!.getBoundingClientRect();
    return [(dx / r.width) * 100, (dy / r.height) * 100];
  };
  return (
    <div className="cropper" ref={el} data-testid="cropper"
      style={{ left: `${crop.x_pct}%`, top: `${crop.y_pct}%`, width: `${crop.w_pct}%`, height: `${crop.h_pct}%` }}
      onPointerDown={(e) => follow(e, (dx, dy) => {
        const [x, y] = pct(dx, dy);
        change({ ...crop, x_pct: clamp(crop.x_pct + x, 0, 100 - crop.w_pct), y_pct: clamp(crop.y_pct + y, 0, 100 - crop.h_pct) });
      })}>
      {CORNERS.map(([name, sx, sy]) => (
        <div key={name} className={`overlay-handle ${name}`} style={{ transform: `translate(${sx * 50}%, ${sy * 50}%)` }} data-testid={`crop-${name}`}
          onPointerDown={(e) => follow(e, (dx, dy) => {
            const [x, y] = pct(dx, dy);
            const w = clamp(crop.w_pct + sx * x, 5, sx > 0 ? 100 - crop.x_pct : crop.x_pct + crop.w_pct);
            const h = clamp(crop.h_pct + sy * y, 5, sy > 0 ? 100 - crop.y_pct : crop.y_pct + crop.h_pct);
            change({
              x_pct: sx < 0 ? crop.x_pct + crop.w_pct - w : crop.x_pct, y_pct: sy < 0 ? crop.y_pct + crop.h_pct - h : crop.y_pct, w_pct: w, h_pct: h,
            });
          })} />
      ))}
    </div>
  );
}

export function Transport() {
  const { time, playing, duration } = usePlayer();
  const step = (d: number) => {
    player.pause();
    player.seek(time + d);
  };
  return (
    <div className="transport">
      <button type="button" className="icon" onClick={() => step(-1 / 30)} aria-label="One frame back"><Icon name="left" /></button>
      <button type="button" className="icon play" onClick={() => player.toggle()} aria-label={playing ? "Pause" : "Play"} data-testid="play" data-playing={playing}>
        <Icon name={playing ? "pause" : "play"} size={24} />
      </button>
      <button type="button" className="icon" onClick={() => step(1 / 30)} aria-label="One frame forward"><Icon name="right" /></button>
      <span className="time" data-testid="time">{clock(time, true)} / {clock(duration, true)}</span>
    </div>
  );
}
