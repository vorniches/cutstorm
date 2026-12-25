/** Clips that are drawn from a page: their settings, and the page itself over the video while it is paused. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CanvasConfig } from "../captions/types";
import { isPhone } from "../project/media";
import { changeSetting, forgetChange, redrawKey, useRedraws, valuesOf, type Values } from "../project/live";
import { player, usePlayer } from "../project/player";
import { currentOutput, useEditor } from "../project/store";
import { clipAt, fitOf, pictureAt, sourceTime, type Placed } from "../project/timeline";
import type { LiveSetting } from "../project/types";
import { chosenClip, here, layerOf } from "./actions";
import { Choice, Slider } from "./ui";

/** The size drafts are drawn in. */
export const PAGE: [number, number] = [1280, 720];

function Setting({ s, value, onChange }: { s: LiveSetting; value: unknown; onChange: (v: unknown) => void }) {
  const label = s.label ?? s.id;
  const id = `setting-${s.id}`;
  if (s.type === "choice") {
    const options = s.options ?? [];
    const now = String(value);
    if (options.length <= 3) return <div><span className="hint">{label}</span><Choice id={id} value={now} options={options.map((o) => [o, o] as const)} onChange={onChange} /></div>;
    return <label>{label}<select value={now} onChange={(e) => onChange(e.target.value)} data-testid={id}>{options.map((o) => <option key={o}>{o}</option>)}</select></label>;
  }
  if (s.type === "number") {
    return <Slider label={label} id={id} value={Number(value)} min={s.min ?? 0} max={s.max ?? 1} step={s.step ?? 0.01} show={String(+Number(value).toFixed(4))} onChange={onChange} />;
  }
  if (s.type === "text") {
    return <label>{label}<textarea rows={3} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} data-testid={id} /></label>;
  }
  return null;
}

export function SettingsPanel() {
  const output = useEditor(currentOutput)!;
  const media = useEditor((s) => s.media);
  useEditor((s) => s.clipId);
  usePlayer((s) => Math.floor(s.time * 4)); // the clip under the playhead
  const itemId = useEditor((s) => s.itemId);
  const insert = output.inserts.find((x) => x.id === itemId && media[x.media_id]?.live);
  const clip = insert ?? chosenClip();
  const redraws = useRedraws();
  const pageError = usePageError();
  const m = clip && media[clip.media_id];
  if (!clip || !m?.live) return <p className="hint">This clip is a recording. Choose one that is drawn from a page to change its settings.</p>;
  const key = redrawKey(output.id, clip.id);
  const redraw = redraws[key];
  const values = valuesOf(m, redraw);
  const change = (patch: Values) => {
    player.pause();
    const h = here();
    const i = h?.placed.findIndex((p) => p.clip.id === clip.id) ?? -1;
    if (h && i >= 0 && i !== h.index) player.seek(h.placed[i].start);
    const x = h && insert && layerOf(h.output, h.placed).inserts.find((s) => s.insert.id === insert.id);
    const { time } = usePlayer.getState();
    if (x && (time < x.start || time >= x.end)) player.seek(Math.min(x.end - 0.05, x.start + Math.min(1, (x.end - x.start) / 2)));
    changeSetting(output.id, clip, patch);
  };
  const error = redraw && (redraw.error ?? pageError);
  return (
    <div className="stack" data-testid="settings">
      {insert && <h3 className="cut-off">{insert.name ?? "Insert"}</h3>}
      {m.live.settings.map((s) => <Setting key={s.id} s={s} value={values[s.id]} onChange={(v) => change({ [s.id]: v })} />)}
      {!m.live.settings.length && <p className="hint">This page has no settings.</p>}
      {redraw && (
        <div className="stack" data-testid="redraw">
          {error ? <p className="error">{error}</p> : <>
            <p className="hint">{redraw.percent ? `Drawing, ${redraw.percent} %.` : "Waiting to be drawn."} Until it is ready, the old version plays.</p>
            <progress max={100} value={redraw.percent} />
          </>}
          <button type="button" onClick={() => forgetChange(key)} data-testid="redraw-cancel">Take the change back</button>
        </div>
      )}
    </div>
  );
}

// ---------- the page over the video ----------

let tell: (error: string | null) => void = () => {};
/** What the page in the editor complains about: known before the server gets to it. */
function usePageError(): string | null {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    tell = setError;
    return () => void (tell = () => {});
  }, []);
  return error;
}

export function LiveFrame({ placed, canvas, target, scale }: { placed: Placed[]; canvas: CanvasConfig; target: [number, number]; scale: number }) {
  const { time, playing, peeking } = usePlayer();
  const { project, media, panel, outputId } = useEditor();
  const redraws = useRedraws();
  const p = placed[clipAt(placed, time)];
  const m = p && media[p.clip.media_id];
  const redraw = p && redraws[redrawKey(outputId ?? "", p.clip.id)];
  // The file is what gets exported. The page is there to see settings change.
  if (!m?.live || isPhone() || (panel !== "settings" && !redraw)) return null;
  const { rect: [x, y, w, h], clip } = pictureAt(canvas, p.clip, m, target, sourceTime(p, time), fitOf(project!.sources, p.clip));
  return (
    <div className={`live${m.alpha ? " clear" : ""}`} style={{
      left: x * scale, top: y * scale, width: PAGE[0], height: PAGE[1], transform: `scale(${(w * scale) / PAGE[0]}, ${(h * scale) / PAGE[1]})`,
      clipPath: clip ? `inset(${clip[1]}% ${100 - clip[0] - clip[2]}% ${100 - clip[1] - clip[3]}% ${clip[0]}%)` : undefined,
    }}>
      <Page key={m.live.page} code={m.live.page} clip={p.clip.id} values={valuesOf(m, redraw)} t={sourceTime(p, time)} still={!playing && !peeking} />
    </div>
  );
}

type Asked = { clip: string; values: Values; t: number };

export function Page({ code, clip, values, t, still }: Asked & { code: string; still: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const wanted = useRef<Asked | null>(null);
  const asked = useRef<{ n: number; what: string; clip: string } | null>(null);
  const loaded = useRef(false);
  const count = useRef(0);
  const last = useRef("");
  // Shown once it has drawn this clip since the video stopped, so nothing flashes.
  const [drawn, setDrawn] = useState<string | null>(null);

  /** One frame at a time: a slider asks for more than a page can draw. */
  const ask = useCallback(() => {
    if (!wanted.current || asked.current || !loaded.current) return;
    const what = JSON.stringify(wanted.current);
    if (what === last.current) return;
    asked.current = { n: ++count.current, what, clip: wanted.current.clip };
    // The page has no origin of its own that could be named here.
    frame.current?.contentWindow?.postMessage({ n: count.current, values: wanted.current.values, t: wanted.current.t }, "*");
  }, []);

  useEffect(() => {
    const answer = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || !asked.current || e.data?.n !== asked.current.n) return;
      const { what, clip: of } = asked.current;
      asked.current = null;
      last.current = what;
      const error = typeof e.data.error === "string" ? e.data.error.slice(0, 600) : null;
      tell(error);
      if (!error && wanted.current?.clip === of) setDrawn(of);
      ask();
    };
    window.addEventListener("message", answer);
    return () => {
      window.removeEventListener("message", answer);
      tell(null);
    };
  }, [ask]);

  const key = JSON.stringify(values);
  useEffect(() => {
    if (!still) {
      wanted.current = null;
      last.current = "";
      setDrawn(null);
      return;
    }
    wanted.current = { clip, values, t };
    ask();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [still, clip, key, t, ask]);

  const shown = still && drawn === clip;
  return (
    <iframe ref={frame} title="Live picture" sandbox="allow-scripts" src={`/api/live/${code}`} tabIndex={-1} style={{ opacity: shown ? 1 : 0 }}
      data-testid="live-frame" data-shown={shown}
      onLoad={() => {
        loaded.current = true;
        ask();
      }} />
  );
}
