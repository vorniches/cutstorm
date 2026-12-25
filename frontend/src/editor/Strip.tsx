/** The timeline: clips as strips of frames. On a phone the playhead stays in the
 * middle and the strip moves under it; elsewhere the playhead moves. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { call } from "../project/api";
import { player, usePlayer } from "../project/player";
import { useUploads } from "../project/media";
import { outputFps, placeTracks, type Placed } from "../project/timeline";
import type { Media, Output, Source, Track } from "../project/types";
import type { Layer } from "./actions";
import { holdAndMove } from "./hold";
import { InsertRow } from "./Inserts";
import { MoveRow } from "./Moves";
import { clock, Icon } from "./ui";

const HEIGHT = 56;
const MAX_ZOOM = 240;
const PER_SHEET = 60;

export type Mark = { id: string; from: number; to: number; label: string };

type Props = {
  placed: Placed[];
  media: Record<string, Media | null>;
  centred: boolean;
  selected?: string | null;
  onSelect?: (clipId: string | null) => void;
  /** An edge of the selected clip or mark was dragged to this source time. */
  onTrim?: (id: string, edge: "in" | "out", at: number, pixel: number) => void;
  onTrimEnd?: (id: string, edge: "in" | "out") => void;
  /** A clip was dropped at this place in the order. */
  onMove?: (id: string, to: number) => void;
  marks?: Mark[];
  /** Start of a part that has no end yet. */
  open?: number | null;
  /** What lies over the clips. */
  layer?: Layer;
  output?: Output;
  source?: (mediaId: string) => Source | undefined;
  showSound?: boolean;
};

export function Strip(props: Props) {
  const { placed, media, centred, marks, selected } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  const [drag, setDrag] = useState<{ id: string; edge: "in" | "out"; from: number; pps: number } | null>(null);
  const [lift, setLift] = useState<Lift | null>(null);
  const lifting = useRef(lift);
  lifting.current = lift;
  const expected = useRef(0);
  /** A finger is on the strip, or it still rolls. The player must not pull at it then. */
  const rolling = useRef(false);
  const rest = useRef<ReturnType<typeof setTimeout>>();
  const duration = placed[placed.length - 1]?.end ?? 0;

  const pad = centred ? width / 2 : 16;
  const fit = duration ? Math.max(0.05, (width - 2 * pad) / duration) : 1;
  const least = centred ? Math.min(20, Math.max(0.2, width / duration || 20)) : fit;
  // The scale must not change under the finger.
  const usual = !centred ? fit : marks ? Math.min(40, Math.max(8, (width * 12) / (duration || 1))) : Math.min(120, Math.max(40, (width * 0.9) / (duration || 1)));
  const pps = drag?.pps ?? Math.min(MAX_ZOOM, Math.max(least, zoom ?? usual));
  const at = useRef({ pps, pad, duration });
  at.current = { pps, pad, duration };

  useLayoutEffect(() => {
    const el = box.current!;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    setWidth(el.clientWidth);
    return () => watch.disconnect();
  }, []);

  const scrollTo = (x: number) => {
    const el = box.current!;
    expected.current = Math.max(0, Math.min(x, el.scrollWidth - el.clientWidth));
    el.scrollLeft = expected.current;
  };

  // Follow the player.
  useEffect(() => {
    const follow = (time: number) => {
      const el = box.current;
      if (!el || drag || rolling.current) return;
      const x = time * at.current.pps;
      if (centred) {
        if (Math.abs(el.scrollLeft - x) > 1.5) scrollTo(x);
      } else if (x < el.scrollLeft || x + 2 * at.current.pad > el.scrollLeft + el.clientWidth) {
        scrollTo(x - el.clientWidth * 0.2);
      }
    };
    follow(usePlayer.getState().time);
    return usePlayer.subscribe((s, prev) => s.time !== prev.time && follow(s.time));
  }, [centred, pps, width, drag]);

  // Pinch and wheel change the zoom around the playhead or the pointer.
  useEffect(() => {
    const el = box.current!;
    let base: { gap: number; pps: number } | null = null;
    const gap = (e: TouchEvent) => Math.abs(e.touches[0].clientX - e.touches[1].clientX) + 1;
    const touch = (e: TouchEvent) => {
      if (e.touches.length !== 2) {
        base = null;
        if (centred && e.type === "touchstart") {
          clearTimeout(rest.current);
          rolling.current = true;
        }
        return;
      }
      rolling.current = false;
      // Only at the start: a listener that may stop every move holds the scrolling up.
      if (e.cancelable && e.type === "touchstart") e.preventDefault();
      if (!base) base = { gap: gap(e), pps: at.current.pps };
      setZoom((base.pps * gap(e)) / base.gap);
    };
    const lifted = (e: TouchEvent) => !e.touches.length && settle();
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const next = Math.min(MAX_ZOOM, Math.max(0.05, at.current.pps * Math.exp(-e.deltaY * 0.004)));
      const x = e.clientX - el.getBoundingClientRect().left;
      const t = (el.scrollLeft + x - at.current.pad) / at.current.pps;
      setZoom(next);
      if (!centred) requestAnimationFrame(() => scrollTo(t * at.current.pps + at.current.pad - x));
    };
    el.addEventListener("touchstart", touch, { passive: false });
    el.addEventListener("touchmove", touch, { passive: true });
    el.addEventListener("touchend", lifted);
    el.addEventListener("touchcancel", lifted);
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("touchstart", touch);
      el.removeEventListener("touchmove", touch);
      el.removeEventListener("touchend", lifted);
      el.removeEventListener("touchcancel", lifted);
      el.removeEventListener("wheel", wheel);
    };
  }, [centred]);

  /** The roll is over when nothing has moved for a moment. */
  const settle = () => {
    clearTimeout(rest.current);
    rest.current = setTimeout(() => (rolling.current = false), 150);
  };

  const onScroll = () => {
    const el = box.current!;
    // Shown again or turned: the browser has moved it, not a finger. It is put right once measured.
    if (el.clientWidth !== width) return;
    setLeft(el.scrollLeft);
    if (rolling.current) settle();
    if (centred && Math.abs(el.scrollLeft - expected.current) > 1.5) {
      expected.current = el.scrollLeft;
      settle();
      if (usePlayer.getState().playing) player.pause();
      player.seek(el.scrollLeft / pps);
    }
  };

  const timeAt = (clientX: number) => {
    const el = box.current!;
    return (clientX - el.getBoundingClientRect().left + el.scrollLeft - at.current.pad) / at.current.pps;
  };

  /** Drag along the strip to look through the video. */
  const scrub = (e: React.PointerEvent) => {
    // A finger scrolls the strip itself.
    if (e.pointerType === "touch" || e.button !== 0) return;
    const target = e.currentTarget as HTMLElement;
    if (centred) {
      const el = box.current!;
      const from = el.scrollLeft + e.clientX;
      const pan = (m: PointerEvent) => {
        if (!lifting.current) el.scrollLeft = from - m.clientX;
      };
      const stop = () => {
        window.removeEventListener("pointermove", pan);
        window.removeEventListener("pointerup", stop);
        window.removeEventListener("pointercancel", stop);
      };
      window.addEventListener("pointermove", pan);
      window.addEventListener("pointerup", stop);
      window.addEventListener("pointercancel", stop);
      return;
    }
    const clip = (e.target as HTMLElement).closest<HTMLElement>("[data-clip]")?.dataset.clip;
    target.setPointerCapture(e.pointerId);
    player.pause();
    player.seek(timeAt(e.clientX));
    const move = (m: PointerEvent) => player.seek(timeAt(m.clientX));
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
    if (clip) props.onSelect?.(clip);
  };

  /** Hold a clip (or drag it with the mouse) to put it elsewhere. */
  const take = (e: React.PointerEvent, i: number) => {
    if (!props.onMove || e.button !== 0 || (e.target as HTMLElement).closest(".handle")) return;
    const { id } = placed[i].clip;
    const mouse = e.pointerType === "mouse" && !centred;
    // The rest of the strip is for looking through the video.
    if (mouse) e.stopPropagation();
    const at = (clientX: number) => clientX - box.current!.getBoundingClientRect().left;
    const first: Lift = { id, from: i, x: at(e.clientX), base: at(e.clientX) - (i + 0.5) * SLOT };
    let { x } = first;
    holdAndMove(e, mouse, {
      start: () => {
        player.pause();
        rolling.current = false;
        setLift(first);
      },
      move: (m) => {
        x = at(m.clientX);
        setLift((l) => l && { ...l, x });
      },
      end: (dropped) => {
        const to = placeOf({ ...(lifting.current ?? first), x }, placed.length);
        setLift(null);
        if (dropped && to !== i) requestAnimationFrame(() => props.onMove!(id, to));
      },
    });
  };

  const pull = (e: React.PointerEvent, id: string, edge: "in" | "out", from: number) => {
    e.stopPropagation();
    e.preventDefault();
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    player.pause();
    const x0 = e.clientX;
    const move = (m: PointerEvent) => props.onTrim?.(id, edge, from + (m.clientX - x0) / at.current.pps, 1 / at.current.pps);
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      setDrag(null);
      props.onTrimEnd?.(id, edge);
    };
    setDrag({ id, edge, from, pps: at.current.pps });
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };

  // More clips than fit: they move along when the held one is at an edge.
  const lifted = !!lift;
  useEffect(() => {
    if (!lifted) return;
    let frame = requestAnimationFrame(function roll() {
      setLift((l) => {
        if (!l) return l;
        const by = l.x < 48 && l.base < 16 ? 6 : l.x > width - 48 && l.base + placed.length * SLOT > width - 16 ? -6 : 0;
        return by ? { ...l, base: l.base + by } : l;
      });
      frame = requestAnimationFrame(roll);
    });
    return () => cancelAnimationFrame(frame);
  }, [lifted, width, placed.length]);

  // While the start of a clip is dragged, its end and all after it stay in place.
  const dragged = drag?.edge === "in" && !marks ? placed.findIndex((p) => p.clip.id === drag.id) : -1;
  const shift = dragged >= 0 ? (placed[dragged].clip.in_sec - drag!.from) * pps : 0;
  const view: [number, number] = [left - pad - 200, left - pad + width + 200];

  return (
    <div className={`strip${centred ? " centred" : ""}${lift ? " sorting" : ""}`} data-testid="strip">
      <div className="strip-scroll" ref={box} onScroll={onScroll} onPointerDown={scrub}
        onClick={(e) => {
          const on = (e.target as HTMLElement).closest("[data-clip],[data-item],.handle");
          if (centred) return !on && props.onSelect?.(null);
          // A tap on a wide window that has a touch screen too.
          if ((e.nativeEvent as PointerEvent).pointerType === "touch") player.seek(timeAt(e.clientX));
        }}>
        <div className="strip-content" style={{ width: duration * pps + 2 * pad }}>
          {!centred && <Ruler duration={duration} pps={pps} pad={pad} view={view} />}
          <div className="lane" style={{ height: HEIGHT }}>
            {placed.map((p, i) => {
              const m = media[p.clip.media_id];
              const x = pad + p.start * pps + (dragged >= 0 && i >= dragged ? shift : 0);
              const w = Math.max(2, (p.end - p.start) * pps);
              const on = !marks && selected === p.clip.id;
              return (
                <div key={`${p.clip.id}-${i}`} className={`clip${on ? " selected" : ""}`} data-clip={p.clip.id} data-testid="clip"
                  style={{ left: x, width: w }}
                  onPointerDown={(e) => take(e, i)} onContextMenu={(e) => e.preventDefault()}
                  onClick={(e) => {
                    if (centred) return props.onSelect?.(on ? null : p.clip.id);
                    if (!props.onMove || (e.target as HTMLElement).closest(".handle")) return;
                    player.pause();
                    player.seek(timeAt(e.clientX));
                    props.onSelect?.(p.clip.id);
                  }}>
                  <div className="clip-body"><Tiles p={p} m={m} pps={pps} x={x - pad} view={view} /></div>
                  {on && (["in", "out"] as const).map((edge) => (
                    <div key={edge} className={`handle ${edge}`} data-testid={`handle-${edge}`}
                      onPointerDown={(e) => pull(e, p.clip.id, edge, edge === "in" ? p.clip.in_sec : p.clip.out_sec)} />
                  ))}
                </div>
              );
            })}
            {marks?.map((k) => (
              <div key={k.id} className={`mark${selected === k.id ? " selected" : ""}`} data-clip={k.id} data-testid="mark"
                style={{ left: pad + k.from * pps, width: Math.max(4, (k.to - k.from) * pps) }}>
                <span>{k.label}</span>
                {selected === k.id && (["in", "out"] as const).map((edge) => (
                  <div key={edge} className={`handle ${edge}`} data-testid={`handle-${edge}`}
                    onPointerDown={(e) => pull(e, k.id, edge, edge === "in" ? k.from : k.to)} />
                ))}
              </div>
            ))}
            {props.open != null && <OpenMark from={props.open} pps={pps} pad={pad} />}
          </div>
          {props.layer && <MoveRow layer={props.layer} pps={pps} pad={pad} view={view} centred={centred} />}
          {props.layer && <InsertRow layer={props.layer} pps={pps} pad={pad} view={view} centred={centred}
            shift={(t) => (dragged >= 0 && t >= placed[dragged].start ? shift : 0)} />}
          {props.showSound && props.output && (
            <Sounds output={props.output} placed={placed} media={media} source={props.source!} pps={pps} pad={pad} />
          )}
          {!centred && <Playhead pps={pps} pad={pad} />}
        </div>
      </div>
      {centred && !lift && <div className="playhead fixed" style={{ height: 72 + (props.layer?.moves.length ? 26 : 0) + (props.layer?.inserts.length ? 30 : 0) + (props.layer?.effects.length ? 26 : 0) }} />}
      {lift && <Sorting lift={lift} placed={placed} media={media} />}
      {centred && duration * pps > 2.5 * width && <Overview placed={placed} marks={marks} duration={duration} part={width / (duration * pps)} />}
      <div className="zoom">
        <button type="button" onClick={() => setZoom(pps / 1.6)} aria-label="Zoom out"><Icon name="minus" size={14} /></button>
        <button type="button" onClick={() => setZoom(pps * 1.6)} aria-label="Zoom in"><Icon name="plus" size={14} /></button>
      </div>
    </div>
  );
}

type Lift = { id: string; from: number; /** Of the finger. */ x: number; /** Of the first place. */ base: number };
const SLOT = HEIGHT + 6;
const placeOf = (l: Lift, count: number) => Math.min(count - 1, Math.max(0, Math.floor((l.x - l.base) / SLOT)));

/** The clips as small squares of one size while one of them is held: long ones would not fit the screen. */
function Sorting({ lift, placed, media }: { lift: Lift; placed: Placed[]; media: Record<string, Media | null> }) {
  const to = placeOf(lift, placed.length);
  const place = (i: number) => (i < lift.from ? (i >= to ? i + 1 : i) : i > lift.from && i <= to ? i - 1 : i);
  return (
    <div className="sorting" data-testid="sorting">
      {placed.map((p, i) => {
        const m = media[p.clip.media_id];
        const held = i === lift.from;
        return (
          <div key={p.clip.id} className={held ? "held" : ""} style={{ width: HEIGHT, height: HEIGHT, transform: held ? `translate(${lift.x - HEIGHT / 2}px, -10px) scale(1.12)` : `translateX(${lift.base + place(i) * SLOT}px)` }}>
            {m && !m.is_audio_only && <Thumb m={m} t={p.clip.in_sec} />}
            <small>{clock(p.end - p.start, true)}</small>
          </div>
        );
      })}
    </div>
  );
}

/** All of a long video in one line, to jump to any place of it. */
function Overview({ placed, marks, duration, part }: { placed: Placed[]; marks?: Mark[]; duration: number; part: number }) {
  const time = usePlayer((s) => s.time);
  const pct = (t: number) => `${(t / duration) * 100}%`;
  const jump = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    player.seek(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * duration);
  };
  return (
    <div className="overview" data-testid="overview" onPointerDown={(e) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      player.pause();
      jump(e);
    }} onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && jump(e)}>
      <div>
        {(marks ?? placed.map((p, i) => ({ id: String(i), from: p.start, to: p.end }))).map((k) => <i key={k.id} className={marks ? "part" : ""} style={{ left: pct(k.from), width: `calc(${pct(k.to - k.from)} - 1px)` }} />)}
        <b style={{ left: pct(time - (part * duration) / 2), width: `${part * 100}%` }} />
      </div>
    </div>
  );
}

function Playhead({ pps, pad }: { pps: number; pad: number }) {
  const time = usePlayer((s) => s.time);
  return <div className="playhead" data-testid="playhead" style={{ left: pad + time * pps }} />;
}

function OpenMark({ from, pps, pad }: { from: number; pps: number; pad: number }) {
  const time = usePlayer((s) => s.time);
  return <div className="mark open" style={{ left: pad + Math.min(from, time) * pps, width: Math.max(2, Math.abs(time - from) * pps) }} />;
}

const STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];

function Ruler({ duration, pps, pad, view }: { duration: number; pps: number; pad: number; view: [number, number] }) {
  const step = STEPS.find((s) => s * pps >= 64) ?? 3600;
  const marks = [];
  for (let i = Math.max(0, Math.floor(view[0] / pps / step)); i * step <= duration && i * step * pps < view[1]; i++) marks.push(i * step);
  return <div className="ruler">{marks.map((t) => <span key={t} style={{ left: pad + t * pps }}>{clock(t, step < 1)}</span>)}</div>;
}

function Tiles({ p, m, pps, x, view }: { p: Placed; m: Media | null | undefined; pps: number; x: number; view: [number, number] }) {
  const uploading = useUploads((s) => !!m && m.id in s);
  if (!m || m.is_audio_only) return m && !uploading ? <Wave path={m.id} from={p.clip.in_sec / m.duration} to={p.clip.out_sec / m.duration} /> : null;
  const w = Math.max(24, HEIGHT * Math.min(2, m.width / m.height));
  const length = (p.end - p.start) * pps;
  const tiles = [];
  for (let k = Math.max(0, Math.floor((view[0] - x) / w)); k * w < length && x + k * w < view[1]; k++) {
    const t = Math.min(p.clip.in_sec + ((k + 0.5) * w) / pps, p.clip.out_sec, m.duration - 0.01);
    tiles.push(<Thumb key={k} m={m} t={t} style={{ left: k * w, width: w }} />);
  }
  return <>{tiles}</>;
}

/** One small frame out of the sheet of its minute. */
export function Thumb({ m, t, style }: { m: { id: string }; t: number; style?: React.CSSProperties }) {
  // An upload has no frames yet.
  const uploading = useUploads((s) => m.id in s);
  const second = Math.max(0, Math.floor(t));
  const cell = second % PER_SHEET;
  return (
    <div className="thumb" style={{
      ...style,
      backgroundImage: uploading ? undefined : `url(/api/media/${m.id}/frames/${Math.floor(second / PER_SHEET)})`,
      backgroundPosition: `${((cell % 10) / 9) * 100}% ${(Math.floor(cell / 10) / 5) * 100}%`,
    }} />
  );
}

const peaks = new Map<string, Promise<number[]>>();

function Wave({ path, from, to }: { path: string; from: number; to: number }) {
  const [values, setValues] = useState<number[]>([]);
  useEffect(() => {
    if (!peaks.has(path)) peaks.set(path, call<{ peaks: number[] }>(`/api/peaks/${path}?bins=4000`).then((r) => r.peaks).catch(() => []));
    let live = true;
    void peaks.get(path)!.then((v) => live && setValues(v));
    return () => void (live = false);
  }, [path]);
  const part = values.slice(Math.floor(from * values.length), Math.ceil(Math.min(1, to) * values.length));
  const step = Math.max(1, Math.floor(part.length / 800));
  let d = "";
  for (let i = 0; i < part.length; i += step) {
    const v = Math.max(0.03, ...part.slice(i, i + step)) * 48;
    d += `M${i} ${50 - v}V${50 + v}`;
  }
  return (
    <svg className="wave" viewBox={`0 0 ${Math.max(1, part.length)} 100`} preserveAspectRatio="none">
      <path d={d} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Sounds({ output, placed, media, source, pps, pad }: {
  output: Output; placed: Placed[]; media: Record<string, Media | null>; source: (id: string) => Source | undefined; pps: number; pad: number;
}) {
  const uploads = useUploads();
  const under = placeTracks(placed, outputFps(output.clips, media as Record<string, Media>), output.tracks);
  const own = new Map<string, Track>();
  for (const p of placed) for (const t of source(p.clip.media_id)?.linked_tracks ?? []) own.set(t.id, t);
  const heard = (p: Placed) => !!media[p.clip.media_id]?.has_audio && (source(p.clip.media_id)?.volume ?? 1) > 0;
  const row = (key: string, name: string, bars: ReactNode) => (
    <div className="sound-row" key={key} data-testid="sound-row"><span className="sound-name">{name}</span>{bars}</div>
  );
  return (
    <div className="sounds">
      {output.source_volume > 0 && placed.some(heard) && row("source", "Video sound", placed.map((p, i) => {
        const m = media[p.clip.media_id];
        return m && heard(p) && !(m.id in uploads) && (
          <div key={i} className="bar" style={{ left: pad + p.start * pps, width: (p.end - p.start) * pps }}>
            <Wave path={m.id} from={p.clip.in_sec / m.duration} to={p.clip.out_sec / m.duration} />
          </div>
        );
      }))}
      {[...own.values()].map((t) => row(t.id, t.name ?? "Track", placed.map((p, i) => {
        const length = t.duration || 1;
        const start = p.clip.in_sec + t.offset;
        const [a, b] = [Math.max(0, start), Math.min(p.clip.out_sec + t.offset, length)];
        return b > a && source(p.clip.media_id)?.linked_tracks.some((x) => x.id === t.id) && (
          <div key={i} className="bar" style={{ left: pad + (p.start + a - start) * pps, width: (b - a) * pps }}>
            <Wave path={`extra/${t.id}`} from={a / length} to={b / length} />
          </div>
        );
      })))}
      {output.tracks.map((t) => row(t.id, t.name ?? "Track", (
        under.filter((h) => h.track === t).flatMap(({ start, end }) => {
          const long = t.duration || end - start;
          const parts: ReactNode[] = [];
          let from = t.in_sec ?? 0;
          for (let at = start; at < end - 1e-3 && parts.length < 200; from = 0) {
            const count = Math.min(end - at, Math.max(0.05, long - (from % long)));
            parts.push(
              <div key={parts.length} className="bar" data-testid="track-bar" style={{ left: pad + at * pps, width: count * pps }}>
                <Wave path={`extra/${t.id}`} from={(from % long) / long} to={((from % long) + count) / long} />
              </div>,
            );
            at += count;
          }
          return parts;
        })
      )))}
    </div>
  );
}
