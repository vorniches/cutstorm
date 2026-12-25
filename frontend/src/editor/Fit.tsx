/** Lays a recording where another picture was: the face goes on the face, once for everything cut from the file. */
import { useEffect, useRef } from "react";
import { create } from "zustand";
import type { CanvasConfig } from "../captions/types";
import { boxAt } from "../project/box";
import { mediaUrl } from "../project/media";
import { changeClip, changeFit } from "../project/ops";
import { player, usePlayer } from "../project/player";
import { currentOutput, edit, editOutput, set, useEditor } from "../project/store";
import { fitOf, pictureAt, pictureOf } from "../project/timeline";
import type { Clip, Fit, Media, Take } from "../project/types";
import { chosenClip, here } from "./actions";
import { follow } from "./follow";
import { Slider, Toggle } from "./ui";

const PLAIN: Fit = { x: 0, y: 0, scale: 1 };
const clamp = (v: number) => Math.min(1, Math.max(-1, v));

/** The picture to go by, and how much of it is seen. */
const useGhost = create<{ id: string | null; shade: number }>(() => ({ id: null, shade: 0.5 }));

/** Pictures the clip can be laid on: its other takes, those drawn from a page first, then any page of the video. */
function useGhosts(clip: Clip | null): { take: Take; m: Media }[] {
  const { media } = useEditor();
  const output = useEditor(currentOutput);
  if (!clip || !output) return [];
  const pages = output.clips.filter((c) => media[c.media_id]?.live);
  const found = [...clip.takes, ...pages].flatMap((take) => {
    const m = media[take.media_id];
    return m && !m.is_audio_only && m.id !== clip.media_id ? [{ take, m }] : [];
  });
  return found.filter((x, i) => found.findIndex((y) => y.m.id === x.m.id) === i).sort((a, b) => Number(!!b.m.live) - Number(!!a.m.live));
}

function change(clip: Clip, fit: Fit): void {
  const { outputId } = useEditor.getState();
  if (outputId) edit((p) => changeFit(p, outputId, clip, fit));
}

export function FitPanel() {
  const project = useEditor((s) => s.project)!;
  const output = useEditor(currentOutput)!;
  const media = useEditor((s) => s.media);
  useEditor((s) => s.clipId);
  usePlayer((s) => Math.floor(s.time * 4)); // the clip under the playhead
  const { id, shade } = useGhost();
  const clip = chosenClip();
  const ghosts = useGhosts(clip);
  const m = clip && media[clip.media_id];
  if (!clip || !m || m.is_audio_only) return <p className="hint">This clip has no picture.</p>;
  const fit = fitOf(project.sources, clip) ?? PLAIN;
  const covers = 1 + 2 * Math.max(Math.abs(fit.x), Math.abs(fit.y));
  const plain = !fit.x && !fit.y && fit.scale === 1;
  const ghost = ghosts.find((g) => g.m.id === id) ?? ghosts[0];
  return (
    <div className="stack" data-testid="fit">
      <p className="hint">Drag the video{ghost ? " until it lies on the picture underneath" : " to where it belongs"}. {clip.fit ? "This is for this clip only." : "This is for everything cut from this file."} Zooms and moves come on top of it.</p>
      <Slider label="Size" id="fit-scale" value={fit.scale} min={0.5} max={3} step={0.01} show={`${Math.round(fit.scale * 100)} %`} onChange={(scale) => change(clip, { ...fit, scale })} />
      {covers > fit.scale + 1e-6 && (
        <div className="stack">
          <p className="hint">Its edge is seen inside the frame.</p>
          <button type="button" onClick={() => change(clip, { ...fit, scale: Math.min(4, Math.ceil(covers * 100) / 100) })} data-testid="fit-cover">Make it large enough</button>
        </div>
      )}
      {ghost && <Slider label="Picture to go by" id="fit-shade" value={shade} min={0} max={1} step={0.05} show={shade ? `${Math.round(shade * 100)} %` : "off"} onChange={(v) => useGhost.setState({ shade: v })} />}
      {ghosts.length > 1 && (
        <label>Go by<select value={ghost.m.id} onChange={(e) => useGhost.setState({ id: e.target.value })} data-testid="fit-ghost">
          {ghosts.map((g) => <option key={g.m.id} value={g.m.id}>{g.m.name ?? "Video"}</option>)}
        </select></label>
      )}
      <Toggle label="Only this clip" hint="When you sat elsewhere in this part of the recording" id="fit-own" value={!!clip.fit}
        onChange={(own) => editOutput((o) => changeClip(o, clip.id, { fit: own ? fit : null }))} />
      <div className="row">
        {!plain && <button type="button" onClick={() => change(clip, PLAIN)} data-testid="fit-reset">Reset</button>}
        <button type="button" onClick={() => set({ panel: "takes" })} data-testid="fit-done">{output.clips.length ? "Back to the takes" : "Done"}</button>
      </div>
    </div>
  );
}

/** Over the video while a recording is fitted. */
export function FitLayer({ canvas, target, scale }: { canvas: CanvasConfig; target: [number, number]; scale: number }) {
  const project = useEditor((s) => s.project)!;
  const media = useEditor((s) => s.media);
  useEditor((s) => s.clipId);
  usePlayer((s) => s.time);
  const { id, shade } = useGhost();
  const clip = chosenClip();
  const ghosts = useGhosts(clip);
  const h = here();
  const m = clip && media[clip.media_id];
  if (!clip || !m || !h || h.placed[h.index].clip.id !== clip.id) return null;
  const ghost = ghosts.find((g) => g.m.id === id) ?? ghosts[0];
  const part = (h.at - clip.in_sec) / (clip.out_sec - clip.in_sec);
  return <>
    {ghost && shade > 0 && <Ghost {...ghost} t={ghost.take.in_sec + part * (ghost.take.out_sec - ghost.take.in_sec)} shade={shade}
      box={(() => {
        // Under the same frame, wherever it is at this moment.
        const { rect, rest } = pictureAt(canvas, clip, ghost.m, target, h.at, fitOf(project.sources, { ...clip, media_id: ghost.m.id, fit: ghost.take.fit }));
        return boxAt(rest, rect, target);
      })()} />}
    <div className="mover" data-testid="fit-mover" onPointerDown={(e) => {
      player.pause();
      const fit = fitOf(project.sources, clip) ?? PLAIN;
      const [, , w, tall] = clip.moves.length ? pictureAt(canvas, clip, m, target, h.at).rect : pictureOf(canvas, clip, m, target).rect;
      follow(e, (dx, dy) => change(clip, { ...fit, x: clamp(fit.x + dx / scale / w), y: clamp(fit.y + dy / scale / tall) }), () => player.toggle());
    }} />
  </>;
}

function Ghost({ m, t, shade, box }: { m: Media; t: number; shade: number; box: Partial<CSSStyleDeclaration> }) {
  const ref = useRef<HTMLVideoElement>(null);
  const at = Math.min(t, Math.max(0, m.duration - 0.05));
  useEffect(() => {
    const el = ref.current!;
    const go = () => !el.seeking && Math.abs(el.currentTime - at) > 0.04 && (el.currentTime = at);
    go();
    el.addEventListener("loadedmetadata", go);
    el.addEventListener("seeked", go);
    return () => {
      el.removeEventListener("loadedmetadata", go);
      el.removeEventListener("seeked", go);
    };
  }, [at]);
  return <div className="picture ghost" style={{ opacity: shade }} data-testid="fit-picture"><video ref={ref} src={mediaUrl(m)} muted playsInline preload="auto" style={box as React.CSSProperties} /></div>;
}
