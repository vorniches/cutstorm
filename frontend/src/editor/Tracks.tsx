/** Music and voices under the clips, as bars that can be moved and cut. */
import { player } from "../project/player";
import { changePiece, isPin, keyOf } from "../project/ops";
import { currentOutput, editOutput, gesture, useEditor } from "../project/store";
import { durationOf, type Heard, type Placed } from "../project/timeline";
import type { Output, Pin, Track } from "../project/types";
import { chooseSound, pinNear, timeOf } from "./actions";
import { follow } from "./follow";
import { holdAndMove } from "./hold";
import { Wave } from "./Strip";

const SHORTEST = 0.2;

/** Pieces of one file share a row where they do not overlap. */
export function rowsOf(tracks: Track[], heard: Heard[]): { id: string; name: string; pieces: Heard[] }[] {
  const rows: { id: string; name: string; pieces: Heard[] }[] = [];
  for (const t of tracks) {
    const h = heard.find((x) => x.track === t);
    const free = rows.find((r) => r.id === t.id && (!h || r.pieces.every((p) => p.end <= h.start + 1e-6 || p.start >= h.end - 1e-6)));
    if (free) h && free.pieces.push(h);
    else rows.push({ id: t.id, name: t.name ?? "Track", pieces: h ? [h] : [] });
  }
  return rows;
}

export function TrackRows({ tracks, heard, placed, pps, pad, centred }: { tracks: Track[]; heard: Heard[]; placed: Placed[]; pps: number; pad: number; centred: boolean }) {
  const itemId = useEditor((s) => s.itemId);
  const total = durationOf(placed);

  /** On a cut or the edge of a word, when one is near. */
  const near = (t: number, ends: boolean): { t: number; pin: Pin } => {
    const within = 8 / pps;
    const cut = [0, ...placed.map((p) => p.end)].find((x) => Math.abs(x - t) < within);
    const pin = pinNear(placed, cut ?? t, cut === undefined ? within : 0, ends);
    return { t: timeOf(placed, pin), pin };
  };
  const startAt = (t: number) => {
    const at = near(t, false);
    return at.t < 1e-6 ? { t: 0, value: 0 } : { t: at.t, value: at.pin };
  };
  const endAt = (t: number) => {
    const at = near(Math.min(t, total), true);
    return at.t > total - 1e-6 ? null : at.pin;
  };
  const change = (before: Output, key: string, patch: Partial<Track>) => editOutput(() => ({ ...before, tracks: changePiece(before.tracks, key, patch) }));

  const hold = (e: React.PointerEvent, h: Heard) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".handle")) return;
    const before = currentOutput(useEditor.getState())!;
    const key = keyOf(h.track);
    const mouse = e.pointerType === "mouse" && !centred;
    if (mouse) e.stopPropagation();
    const x0 = e.clientX;
    let done = () => {};
    holdAndMove(e, mouse, {
      start: () => {
        done = gesture();
        player.pause();
        chooseSound(key);
      },
      move: (m) => {
        const { t, value } = startAt(Math.min(Math.max(0, h.start + (m.clientX - x0) / pps), total - SHORTEST));
        // One without an end goes on as long as it can, wherever it begins.
        change(before, key, { start: value, ...(h.track.end != null && { end: endAt(t + h.end - h.start) }) });
        player.seek(t);
      },
      end: () => done(),
    });
  };

  const pull = (e: React.PointerEvent, h: Heard, edge: "in" | "out") => {
    const before = currentOutput(useEditor.getState())!;
    const { track } = h;
    const key = keyOf(track);
    const skipped = track.in_sec ?? 0;
    const round = track.loop && track.duration ? track.duration : 0;
    player.pause();
    follow(e, (dx) => {
      if (edge === "in") {
        // What is heard later stays where it is.
        const { t, value } = startAt(Math.min(Math.max(round ? 0 : h.start - skipped, 0, h.start + dx / pps), h.end - SHORTEST));
        const from = skipped + t - h.start;
        change(before, key, { start: value, in_sec: round ? ((from % round) + round) % round : Math.max(0, from) });
        return player.seek(t);
      }
      const most = round || track.duration == null ? total : Math.min(total, h.start + track.duration - skipped);
      const t = Math.min(Math.max(h.end + dx / pps, h.start + SHORTEST), most);
      const end = t > most - 8 / pps ? null : endAt(t);
      change(before, key, { end });
      player.seek(Math.max(h.start, (isPin(end) ? timeOf(placed, end) : t) - 0.04));
    });
  };

  return (
    <>
      {rowsOf(tracks, heard).map((r, n) => (
        <div className="sound-row" key={`${r.id} ${n}`} data-testid="sound-row">
          <span className="sound-name">{r.name}</span>
          {r.pieces.map((h) => {
            const key = keyOf(h.track);
            const on = key === itemId;
            return (
              <div key={key} className={`piece${on ? " selected" : ""}${h.track.muted ? " muted" : ""}`} style={{ left: pad + h.start * pps, width: Math.max(6, (h.end - h.start) * pps) }}
                data-item={key} data-testid="piece" onContextMenu={(e) => e.preventDefault()} onPointerDown={(e) => hold(e, h)}
                onClick={(e) => {
                  e.stopPropagation();
                  if ((e.target as HTMLElement).closest(".handle")) return;
                  if (centred) return chooseSound(on ? null : key);
                  chooseSound(key, h.start + (e.clientX - e.currentTarget.getBoundingClientRect().left) / pps);
                }}>
                <Rounds h={h} pps={pps} />
                {on && (["in", "out"] as const).map((edge) => (
                  <div key={edge} className={`handle ${edge}`} data-testid={`piece-${edge}`} onPointerDown={(e) => pull(e, h, edge)} />
                ))}
              </div>
            );
          })}
        </div>
      ))}
    </>
  );
}

/** One wave for every time the file begins again. */
function Rounds({ h, pps }: { h: Heard; pps: number }) {
  const { track: t, start, end } = h;
  const long = t.duration || end - start;
  const parts = [];
  let from = t.in_sec ?? 0;
  for (let at = start; at < end - 1e-3 && parts.length < 200; from = 0) {
    const count = Math.min(end - at, Math.max(0.05, long - (from % long)));
    parts.push(
      <div key={parts.length} className="bar" data-testid="track-bar" style={{ left: (at - start) * pps, width: count * pps }}>
        <Wave path={`extra/${t.id}`} from={(from % long) / long} to={((from % long) + count) / long} />
      </div>,
    );
    at += count;
  }
  return <>{parts}</>;
}
