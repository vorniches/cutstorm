/** The timeline: clips as strips of frames. On a phone the playhead stays in the
 * middle and the strip moves under it; elsewhere the playhead moves. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { call } from "../project/api";
import { player, usePlayer } from "../project/player";
import { useUploads } from "../project/media";
import type { Placed } from "../project/timeline";
import type { Media, Output, Track } from "../project/types";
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
  marks?: Mark[];
  /** Start of a part that has no end yet. */
  open?: number | null;
  rows?: ReactNode;
  output?: Output;
  linked?: (mediaId: string) => Track[];
  showSound?: boolean;
};

export function Strip(props: Props) {
  const { placed, media, centred, marks, selected } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  const [drag, setDrag] = useState<{ id: string; edge: "in" | "out"; from: number; pps: number } | null>(null);
  const expected = useRef(0);
  const duration = placed[placed.length - 1]?.end ?? 0;

  const pad = centred ? width / 2 : 16;
  const fit = duration ? Math.max(0.05, (width - 2 * pad) / duration) : 1;
  const least = centred ? Math.min(20, Math.max(0.2, width / duration || 20)) : fit;
  // The scale must not change under the finger.
  const pps = drag?.pps ?? Math.min(MAX_ZOOM, Math.max(least, zoom ?? (centred ? 40 : fit)));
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
      if (!el || drag) return;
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
        return;
      }
      e.preventDefault();
      if (!base) base = { gap: gap(e), pps: at.current.pps };
      setZoom((base.pps * gap(e)) / base.gap);
    };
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
    el.addEventListener("touchmove", touch, { passive: false });
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("touchstart", touch);
      el.removeEventListener("touchmove", touch);
      el.removeEventListener("wheel", wheel);
    };
  }, [centred]);

  const onScroll = () => {
    const el = box.current!;
    setLeft(el.scrollLeft);
    if (centred && Math.abs(el.scrollLeft - expected.current) > 1.5) {
      expected.current = el.scrollLeft;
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
    if (centred || e.button !== 0) return;
    const target = e.currentTarget as HTMLElement;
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

  // While the start of a clip is dragged, its end and all after it stay in place.
  const dragged = drag?.edge === "in" && !marks ? placed.findIndex((p) => p.clip.id === drag.id) : -1;
  const shift = dragged >= 0 ? (placed[dragged].clip.in_sec - drag!.from) * pps : 0;
  const view: [number, number] = [left - pad - 200, left - pad + width + 200];

  return (
    <div className={`strip${centred ? " centred" : ""}`} data-testid="strip">
      <div className="strip-scroll" ref={box} onScroll={onScroll} onPointerDown={scrub}
        onClick={(e) => centred && !(e.target as HTMLElement).closest("[data-clip],.handle") && props.onSelect?.(null)}>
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
                  onClick={() => centred && props.onSelect?.(on ? null : p.clip.id)}>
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
          {props.showSound && props.output && (
            <Sounds output={props.output} placed={placed} media={media} linked={props.linked!} pps={pps} pad={pad} />
          )}
          {!centred && <Playhead pps={pps} pad={pad} />}
        </div>
      </div>
      {centred && <div className="playhead fixed" />}
      <div className="zoom">
        <button type="button" onClick={() => setZoom(pps / 1.6)} aria-label="Zoom out"><Icon name="minus" size={14} /></button>
        <button type="button" onClick={() => setZoom(pps * 1.6)} aria-label="Zoom in"><Icon name="plus" size={14} /></button>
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

function Sounds({ output, placed, media, linked, pps, pad }: {
  output: Output; placed: Placed[]; media: Record<string, Media | null>; linked: (id: string) => Track[]; pps: number; pad: number;
}) {
  const uploads = useUploads();
  const total = placed[placed.length - 1]?.end ?? 0;
  const own = new Map<string, Track>();
  for (const p of placed) for (const t of linked(p.clip.media_id)) own.set(t.id, t);
  const row = (key: string, name: string, bars: ReactNode) => (
    <div className="sound-row" key={key} data-testid="sound-row"><span className="sound-name">{name}</span>{bars}</div>
  );
  return (
    <div className="sounds">
      {output.source_volume > 0 && placed.some((p) => media[p.clip.media_id]?.has_audio) && row("source", "Video sound", placed.map((p, i) => {
        const m = media[p.clip.media_id];
        return m && m.has_audio && !(m.id in uploads) && (
          <div key={i} className="bar" style={{ left: pad + p.start * pps, width: (p.end - p.start) * pps }}>
            <Wave path={m.id} from={p.clip.in_sec / m.duration} to={p.clip.out_sec / m.duration} />
          </div>
        );
      }))}
      {[...own.values()].map((t) => row(t.id, t.name ?? "Track", placed.map((p, i) => linked(p.clip.media_id).some((x) => x.id === t.id) && (
        <div key={i} className="bar" style={{ left: pad + p.start * pps, width: (p.end - p.start) * pps }}>
          <Wave path={`extra/${t.id}`} from={p.clip.in_sec / (t.duration || 1)} to={p.clip.out_sec / (t.duration || 1)} />
        </div>
      ))))}
      {output.tracks.map((t) => row(t.id, t.name ?? "Track", (
        <div className="bar" style={{ left: pad, width: Math.min(total, t.duration ?? total) * pps }}>
          <Wave path={`extra/${t.id}`} from={0} to={t.duration ? Math.min(1, total / t.duration) : 1} />
        </div>
      )))}
    </div>
  );
}
