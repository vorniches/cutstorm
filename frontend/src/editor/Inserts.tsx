/** Pictures, videos and short sounds over the clips: on the video, on the strip, and their panel. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { boxAt } from "../project/box";
import { isPhone, mediaUrl } from "../project/media";
import { changeEffect, changeInsert, changePins, confirmPlace, isPin, removeItem, samePin } from "../project/ops";
import { wordsOf } from "../project/pins";
import { player, usePlayer } from "../project/player";
import { currentOutput, editOutput, gesture, report, set, useEditor } from "../project/store";
import { frameNumber, laid, outputFps, placeEffects, placeInserts, placeMoves, placeTracks, pose, transcriptOf, type Placed, type Shown } from "../project/timeline";
import type { Insert, Media, Motion, Output, Pin } from "../project/types";
import { Page, PAGE } from "./Live";
import { redrawKey, useRedraws, valuesOf } from "../project/live";
import { addEffects, addInserts, chooseItem, layerOf, pinNear, putInsert, type Layer } from "./actions";
import { follow } from "./follow";
import { holdAndMove } from "./hold";
import { Thumb } from "./Strip";
import { Choice, clock, FileButton, Icon, More, Slider, Toggle } from "./ui";

const SHORTEST = 0.1;

/** What lies over the clips of the current output. */
export function useLayer(output: Output | null, placed: Placed[]): Layer {
  const media = useEditor((s) => s.media);
  const { clips, inserts, effects, tracks } = output ?? { clips: [], inserts: [], effects: [], tracks: [] };
  return useMemo(() => {
    const fps = outputFps(clips, media as Record<string, Media>);
    return { placed, moves: placeMoves(placed), inserts: placeInserts(placed, fps, inserts), effects: placeEffects(placed, fps, effects), heard: placeTracks(placed, fps, tracks) };
  }, [placed, clips, inserts, effects, tracks, media]);
}

// ---------- on the video ----------

/** So long before it is seen, an insert is loaded. */
const EARLY = 4;

export function InsertLayer({ shown, target, background }: { shown: Shown[]; target: [number, number]; background: string }) {
  const media = useEditor((s) => s.media);
  // Only a change of what is seen draws this anew.
  const near = usePlayer((s) => {
    if (s.peeking) return "";
    const t = Math.min(s.time, s.duration - 1e-3) + 1e-6;
    // The video is repeated: near its end, its beginning is next.
    const next = s.loop?.what === "video" ? t - s.duration : -Infinity;
    return shown.map((x) => (t >= x.from - EARLY && t < x.to ? (t < x.from ? "-" : "+") : next >= x.from - EARLY ? "-" : " ")).join("");
  });
  return (
    <div className="inserts">
      {shown.map((x, n) => {
        const m = media[x.insert.media_id];
        if (!m || (near[n] ?? " ") === " ") return null;
        return <InsertItem key={x.insert.id} x={x} m={m} target={target} seen={near[n] === "+"} background={background} />;
      })}
    </div>
  );
}

function InsertItem({ x, m, target, seen, background }: { x: Shown; m: Media; target: [number, number]; seen: boolean; background: string }) {
  const box = useRef<HTMLDivElement>(null);
  const { insert } = x;
  const redraw = useRedraws((s) => s[redrawKey(useEditor.getState().outputId ?? "", insert.id)]);
  const setting = useEditor((s) => s.panel === "settings" && s.itemId === insert.id);
  // As with clips: the page itself is there to see settings change.
  const live = m.live && !isPhone() && (setting || redraw) ? m.live : null;
  // Its motions change it with every frame, without React.
  useLayoutEffect(() => {
    const back = box.current!.querySelector<HTMLElement>(".insert-back");
    const picture = box.current!.querySelector<HTMLElement>("img, video")!;
    const rest = laid([m.width, m.height], target, insert.mode, insert.x, insert.y, insert.size);
    const first = x.firstFrame - x.before;
    const last = x.firstFrame + x.frames + x.after - 1;
    let drawn = -1;
    const draw = () => {
      const n = Math.min(last, Math.max(first, frameNumber(x, usePlayer.getState().time)));
      if (n === drawn) return;
      drawn = n;
      const p = pose(x, rest, target, n);
      Object.assign(picture.style, boxAt(rest, p.rect, target), { opacity: String(p.shade) });
      const page = box.current!.querySelector<HTMLElement>(".live");
      if (page) {
        const scale = box.current!.clientWidth / target[0];
        const [left, top, w, h] = p.rect;
        Object.assign(page.style, {
          left: `${left * scale}px`, top: `${top * scale}px`, width: `${PAGE[0]}px`, height: `${PAGE[1]}px`,
          transform: `scale(${(w * scale) / PAGE[0]}, ${(h * scale) / PAGE[1]})`, opacity: String(p.shade),
        });
      }
      if (back) back.style.opacity = String(p.back);
    };
    draw();
    return usePlayer.subscribe(draw);
  });
  return (
    <div ref={box} style={{ visibility: seen ? "visible" : "hidden" }} data-testid={seen ? "insert-shown" : undefined} data-item={insert.id}>
      {insert.backdrop && <div className="insert-back" style={{ background }} />}
      {m.picture ? <img src={mediaUrl(m)} alt="" draggable={false} /> : <InsertVideo x={x} m={m} />}
      {live && <div className={`live${m.alpha ? " clear" : ""}`}><InsertPage key={live.page} x={x} code={live.page} values={valuesOf(m, redraw)} last={m.duration} /></div>}
    </div>
  );
}

function InsertPage({ x, code, values, last }: { x: Shown; code: string; values: Record<string, unknown>; last: number }) {
  const { time, playing, peeking } = usePlayer();
  const t = Math.min(last, x.insert.in_sec + Math.max(0, time - x.from));
  return <Page code={code} clip={x.insert.id} values={values} t={t} still={!playing && !peeking} />;
}

function placeOf(i: Insert, m: Media, target: [number, number]): React.CSSProperties {
  const [x, y, w, h] = laid([m.width, m.height], target, i.mode, i.x, i.y, i.size);
  return { left: `${(x / target[0]) * 100}%`, top: `${(y / target[1]) * 100}%`, width: `${(w / target[0]) * 100}%`, height: `${(h / target[1]) * 100}%` };
}

function InsertVideo({ x, m }: { x: Shown; m: Media }) {
  const ref = useRef<HTMLVideoElement>(null);
  const { in_sec } = x.insert;
  const { from: start, to: end } = x;
  useEffect(() => {
    const el = ref.current!;
    // Its sound comes from the mixer.
    el.muted = true;
    /** Keep to the clips. The last frame stays when the file is over. */
    const sync = () => {
      const { time, playing, speed } = usePlayer.getState();
      if (el.readyState === 0 || el.seeking) return;
      const seen = time >= start - 1e-6 && time < end;
      const last = Math.max(0, el.duration - 0.04);
      const at = Math.min(last, seen ? in_sec + time - start : in_sec);
      const runs = seen && playing && at < last;
      if (el.playbackRate !== speed) el.playbackRate = speed;
      if (Math.abs(el.currentTime - at) > (runs ? 0.15 : 0.01)) el.currentTime = at;
      if (!runs) el.pause();
      else if (el.paused) void el.play().catch(() => {});
    };
    // The copy a browser can play may still be made.
    const again = () => setTimeout(() => el.isConnected && el.load(), 1500);
    const events = ["seeked", "loadeddata"] as const;
    events.forEach((e) => el.addEventListener(e, sync));
    el.addEventListener("error", again);
    const stop = usePlayer.subscribe(sync);
    sync();
    return () => {
      stop();
      events.forEach((e) => el.removeEventListener(e, sync));
      el.removeEventListener("error", again);
      el.pause();
    };
  }, [in_sec, start, end]);
  return <video ref={ref} src={mediaUrl(m)} playsInline preload="auto" disablePictureInPicture />;
}

/** Drag the chosen insert over the video. */
export function InsertMover({ shown, target, scale }: { shown: Shown[]; target: [number, number]; scale: number }) {
  const itemId = useEditor((s) => s.itemId);
  const x = shown.find((s) => s.insert.id === itemId);
  const seen = usePlayer((s) => !!x && !s.playing && s.time >= x.start - 1e-6 && Math.min(s.time, s.duration - 1e-3) < x.end);
  const m = useEditor((s) => (x ? s.media[x.insert.media_id] : null));
  if (!x || !m || !seen) return null;
  const i = x.insert;
  const [, , w, h] = laid([m.width, m.height], target, i.mode, i.x, i.y, i.size);
  /** All the way is where it touches the edge, or where its own edge is seen. */
  const moved = (at: number, by: number, room: number) => (Math.abs(room) < 1 ? at : Math.min(100, Math.max(0, at + (by / scale / room) * 100)));
  return (
    <div className="mover" data-testid="insert-mover" onPointerDown={(e) => follow(e, (dx, dy) => editOutput((o) => changeInsert(o, i.id, {
      x: moved(i.x, dx, target[0] - w), y: moved(i.y, dy, target[1] - h),
    })), () => player.toggle())}>
      <div className="insert-frame" style={placeOf(i, m, target)} />
    </div>
  );
}

// ---------- on the strip ----------

export function InsertRow({ layer, pps, pad, view, centred, shift }: {
  layer: Layer; pps: number; pad: number; view: [number, number]; centred: boolean;
  /** Pixels that clips move by from a place on, while the start of one is dragged. */
  shift: (at: number) => number;
}) {
  const itemId = useEditor((s) => s.itemId);
  const media = useEditor((s) => s.media);
  const { placed } = layer;

  /** Move pinned moments, and all that is pinned to the same ones: a sound stays with the picture it belongs to. */
  const move = (before: Output, changes: [Pin, Pin][]) =>
    editOutput(() => changePins(before, (p) => changes.find(([from]) => samePin(from, p))?.[1] ?? p));

  const hold = (e: React.PointerEvent, id: string, start: number, pins: Pin[], length: number) => {
    if (e.button !== 0) return;
    const before = currentOutput(useEditor.getState())!;
    const mouse = e.pointerType === "mouse" && !centred;
    if (mouse) e.stopPropagation();
    const x0 = e.clientX;
    let done = () => {};
    const total = placed[placed.length - 1].end;
    holdAndMove(e, mouse, {
      start: () => {
        done = gesture();
        chooseItem(id);
        player.pause();
      },
      move: (ev) => {
        const t = Math.min(Math.max(0, start + (ev.clientX - x0) / pps), total - SHORTEST);
        const first = pinNear(placed, t, 8 / pps);
        const to = [first, ...(pins.length > 1 ? [pinNear(placed, Math.min(total, t + length), 0, true)] : [])];
        move(before, pins.map((p, n) => [p, to[n]]));
        player.seek(t);
      },
      end: () => done(),
    });
  };

  const pull = (e: React.PointerEvent, x: Shown, edge: "in" | "out") => {
    const before = currentOutput(useEditor.getState())!;
    const { start, end, id } = x.insert;
    player.pause();
    follow(e, (dx) => {
      const by = dx / pps;
      if (edge === "in") {
        const t = Math.min(Math.max(0, x.start + by), x.end - SHORTEST);
        move(before, [[start, pinNear(placed, t, 8 / pps)]]);
        return player.seek(t);
      }
      const t = Math.min(Math.max(x.end + by, x.start + SHORTEST), placed[placed.length - 1].end);
      if (typeof end === "number") editOutput(() => changeInsert(before, id, { end: t - x.start }));
      else if (isPin(end)) move(before, [[end, pinNear(placed, t, 8 / pps, true)]]);
      else editOutput(() => changeInsert(before, id, { end: pinNear(placed, t, 8 / pps, true) }));
      player.seek(Math.max(x.start, t - 0.04));
    });
  };

  const inView = (x: number, w: number) => x + w > view[0] && x < view[1];
  const tap = (id: string, at: number) => (e: React.MouseEvent) => {
    e.stopPropagation();
    chooseItem(id === itemId && centred ? null : id, at);
  };
  return (
    <>
      {layer.inserts.length > 0 && (
        <div className="insert-row" data-testid="insert-row">
          {layer.inserts.map((x) => {
            const { insert } = x;
            const m = media[insert.media_id];
            const left = x.start * pps + shift(x.start);
            const w = Math.max(6, (x.end - x.start) * pps);
            const on = insert.id === itemId;
            return (inView(left, w) || on) && (
              <div key={insert.id} className={`insert-bar${on ? " selected" : ""}${insert.check ? " check" : ""}`} style={{ left: pad + left, width: w }}
                data-item={insert.id} data-testid="insert-bar" onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => !(e.target as HTMLElement).closest(".handle") && hold(e, insert.id, x.start, [insert.start, ...(isPin(insert.end) ? [insert.end] : [])], x.end - x.start)}
                onClick={tap(insert.id, x.start)}>
                {x.before > 0 && <i className="way in" style={{ width: (x.start - x.from) * pps }} />}
                {x.after > 0 && <i className="way out" style={{ width: (x.to - x.end) * pps }} />}
                <div className="insert-body">{m && (m.picture ? <img src={mediaUrl(m)} alt="" draggable={false} /> : <Thumb m={m} t={insert.in_sec} />)}<span className="cut-off">{insert.name ?? "Insert"}</span></div>
                {on && (["in", "out"] as const).map((edge) => (
                  <div key={edge} className={`handle ${edge}`} data-testid={`insert-${edge}`} onPointerDown={(e) => pull(e, x, edge)} onClick={(e) => e.stopPropagation()} />
                ))}
              </div>
            );
          })}
        </div>
      )}
      {layer.effects.length > 0 && (
        <div className="effect-row" data-testid="effect-row">
          {layer.effects.map(({ effect: s, start }) => {
            const hit = start + s.lead;
            const left = hit * pps + shift(hit);
            return (inView(left, 120) || s.id === itemId) && (
              <button key={s.id} type="button" className={`effect-mark${s.id === itemId ? " selected" : ""}${s.check ? " check" : ""}`} style={{ left: pad + left }}
                title={s.name ?? "Sound"} data-item={s.id} data-testid="effect-mark" onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => hold(e, s.id, hit, [s.at], 0)} onClick={tap(s.id, hit)}><Icon name="sound" size={12} /></button>
            );
          })}
        </div>
      )}
    </>
  );
}

// ---------- the panel ----------

/** The word at a pinned moment, to see whether it is the right one. */
export function useWordAt(): (p: Pin) => string | null {
  const project = useEditor((s) => s.project)!;
  const output = useEditor(currentOutput)!;
  const transcripts = useEditor((s) => s.transcripts);
  return (p) => {
    const clip = output.clips.find((c) => c.id === p.clip);
    if (!clip) return null;
    const word = wordsOf(transcriptOf(project, transcripts, clip.media_id)).find((w) => w.end > p.at + 0.02);
    return word && word.start < p.at + 1 ? word.text.trim() : null;
  };
}

export function InsertsPanel({ placed }: { placed: Placed[] }) {
  const output = useEditor(currentOutput)!;
  const project = useEditor((s) => s.project)!;
  const { media, itemId } = useEditor();
  const layer = useLayer(output, placed);
  const wordAt = useWordAt();
  const [busy, setBusy] = useState(false);
  const run = (work: Promise<void>) => {
    setBusy(true);
    void work.catch(report).finally(() => setBusy(false));
  };
  const rows = [
    ...layer.inserts.map((x) => ({ id: x.insert.id, name: x.insert.name ?? "Insert", at: x.start, pin: x.insert.start, check: x.insert.check, icon: "inserts" })),
    ...layer.effects.map(({ effect: e, start }) => ({ id: e.id, name: e.name ?? "Sound", at: start + e.lead, pin: e.at, check: e.check, icon: "sound" })),
  ].sort((a, b) => a.at - b.at);
  // Its words were cut away. They come back when the clip is made longer.
  const hidden = output.inserts.length + output.effects.length - rows.length;
  const files = project.sources.map((s) => media[s.media_id]).filter((m): m is Media => !!m && !m.is_audio_only);

  if (output.loop) return <p className="hint">Nothing can be put over a clip that repeats. Turn off “Repeat the clip” in Sound first.</p>;
  return (
    <div className="stack" data-testid="inserts">
      <div className="row add-row">
        <FileButton id="add-insert" accept="image/*,video/*,.mkv" onFiles={(f) => run(addInserts(f))}><Icon name="plus" size={16} />Picture or video</FileButton>
        <FileButton id="add-effect" accept="audio/*" onFiles={(f) => run(addEffects(f))}><Icon name="plus" size={16} />Sound effect</FileButton>
      </div>
      {busy && <p className="hint" role="status">Adding the file…</p>}
      <Chosen key={itemId} layer={layer} run={run} busy={busy} />
      {rows.length > 0 && (
        <div>
          {rows.map((r) => {
            const word = wordAt(r.pin);
            return (
              <button key={r.id} type="button" className={`take${r.id === itemId ? " active" : ""}`} aria-pressed={r.id === itemId} onClick={() => chooseItem(r.id, r.at)} data-testid="item">
                <Icon name={r.icon} size={14} />
                <span className="cut-off">{r.name}</span>
                {r.check ? <small className="to-check">check</small> : word && <small className="cut-off word">{word}</small>}
                <time>{clock(r.at, true)}</time>
              </button>
            );
          })}
        </div>
      )}
      {!rows.length && <p className="hint">A picture or a video over the clips stays on its words, whatever you cut around it. It starts at the playhead.</p>}
      {hidden > 0 && <p className="hint" data-testid="items-hidden">{hidden === 1 ? "One is" : `${hidden} are`} not seen: the words under {hidden === 1 ? "it" : "them"} are cut away.</p>}
      {files.length > 0 && (
        <More title="Use a file of the project">
          <div>{files.map((m) => (
            <button key={m.id} type="button" className="take" onClick={() => putInsert(m, m.name ?? "Video", usePlayer.getState().time)} data-testid="project-file">
              <Icon name="plus" size={12} /><span className="cut-off">{m.name ?? "Video"}</span>
            </button>
          ))}</div>
        </More>
      )}
    </div>
  );
}

const MOTIONS = [["none", "at once"], ["fade", "fades"], ["fly", "flies"], ["zoom", "zooms"]] as const;
const SIDES = [["left", "Left"], ["right", "Right"], ["top", "Top"], ["bottom", "Bottom"]] as const;

function MotionChoice({ id, label, value, onChange }: { id: string; label: string; value: Motion | null; onChange: (m: Motion | null) => void }) {
  return (
    <div className="stack">
      <div><span className="hint">{label}</span>
        <Choice id={id} value={value?.kind ?? "none"} options={MOTIONS}
          onChange={(kind) => onChange(kind === "none" ? null : { duration: 0.4, side: "right", ...value, kind })} />
      </div>
      {value?.kind === "fly" && <Choice id={`${id}-side`} value={value.side} options={SIDES} onChange={(side) => onChange({ ...value, side })} />}
      {value && <Slider label={`${label} in`} id={`${id}-time`} value={value.duration} min={0.1} max={2} step={0.05} show={`${value.duration.toFixed(2)} s`}
        onChange={(duration) => onChange({ ...value, duration })} />}
    </div>
  );
}

function Chosen({ layer, run, busy }: { layer: Layer; run: (work: Promise<void>) => void; busy: boolean }) {
  const output = useEditor(currentOutput)!;
  const itemId = useEditor((s) => s.itemId);
  const media = useEditor((s) => s.media);
  const insert = output.inserts.find((x) => x.id === itemId);
  const effect = output.effects.find((x) => x.id === itemId);
  if (!insert && !effect) return null;
  const remove = () => {
    editOutput((o) => removeItem(o, itemId!));
    set({ itemId: null });
  };
  const asked = (insert ?? effect)!.check && (
    <div className="stack check-note" data-testid="check-note">
      <p>The word it was on is not said in this take, so its place is a guess.</p>
      <button type="button" onClick={() => editOutput((o) => confirmPlace(o, itemId!))} data-testid="check-done">The place is right</button>
    </div>
  );
  if (effect) {
    return (
      <div className="stack chosen" data-testid="chosen">
        <h3 className="cut-off">{effect.name ?? "Sound"}</h3>
        {asked}
        <Slider label="Volume" id="effect-volume" value={effect.volume} min={0} max={2} step={0.05} show={`${Math.round(effect.volume * 100)} %`}
          onChange={(volume) => editOutput((o) => changeEffect(o, effect.id, { volume }))} />
        <Slider label="Starts earlier by" id="effect-lead" value={effect.lead} min={0} max={Math.min(5, Math.max(effect.lead, effect.duration ?? 1))} step={0.01} show={`${effect.lead.toFixed(2)} s`}
          onChange={(lead) => editOutput((o) => changeEffect(o, effect.id, { lead }))} />
        <button type="button" onClick={remove} data-testid="item-remove"><Icon name="trash" size={16} />Remove</button>
      </div>
    );
  }
  const i = insert!;
  const m = media[i.media_id];
  const change = (patch: Partial<Insert>) => editOutput((o) => changeInsert(o, i.id, patch));
  const until = i.end === "next" ? "next" : "own";
  return (
    <div className="stack chosen" data-testid="chosen">
      <h3 className="cut-off">{i.name ?? "Insert"}</h3>
      {asked}
      {!m && <p className="error">This file is not on the computer any more. Choose another one.</p>}
      <div><span className="hint">Shown until</span>
        <Choice id="insert-until" value={until} options={[["own", "its own end"], ["next", "the next insert"]]} onChange={(v) => {
          if (v === until) return;
          if (v === "next") return change({ end: "next" });
          const x = layerOf(output, layer.placed).inserts.find((s) => s.insert.id === i.id);
          if (x) change({ end: pinNear(layer.placed, x.end, 0, true) });
        }} />
      </div>
      <Choice id="insert-mode" value={i.mode} options={[["fit", "Whole picture"], ["fill", "Fill the frame"]]} onChange={(mode) => change({ mode })} />
      <Slider label="Size" id="insert-size" value={i.size} min={0.1} max={3} step={0.01} show={`${Math.round(i.size * 100)} %`} onChange={(size) => change({ size })} />
      <p className="hint">Drag it over the video to move it.</p>
      <Toggle label="Hide the video behind it" id="insert-backdrop" value={i.backdrop} onChange={(backdrop) => change({ backdrop })} />
      <MotionChoice id="insert-enter" label="Arrives" value={i.enter} onChange={(enter) => change({ enter })} />
      <MotionChoice id="insert-leave" label="Leaves" value={i.leave} onChange={(leave) => change({ leave })} />
      <Slider label="Grows slowly by" id="insert-push" value={i.push} min={0} max={0.3} step={0.01} show={i.push ? `${Math.round(i.push * 100)} %` : "off"} onChange={(push) => change({ push })} />
      {m && !m.picture && <>
        {m.has_audio && <Slider label="Its sound" id="insert-volume" value={i.volume} min={0} max={1} step={0.05} show={i.volume ? `${Math.round(i.volume * 100)} %` : "off"} onChange={(volume) => change({ volume })} />}
        <Slider label="Plays from" id="insert-in" value={i.in_sec} min={0} max={Math.max(0.1, m.duration - 0.1)} step={0.05} show={clock(i.in_sec, true)} onChange={(in_sec) => change({ in_sec })} />
      </>}
      {m?.live && <button type="button" onClick={() => set({ panel: "settings" })} data-testid="insert-settings"><Icon name="settings" size={16} />Settings of the page</button>}
      <div className="row">
        <FileButton id="insert-replace" accept="image/*,video/*,.mkv" multiple={false} onFiles={(f) => !busy && run(addInserts(f, i.id))}>Replace</FileButton>
        <button type="button" onClick={remove} data-testid="item-remove"><Icon name="trash" size={16} />Remove</button>
      </div>
    </div>
  );
}
