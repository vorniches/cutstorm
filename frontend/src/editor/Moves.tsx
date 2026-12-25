/** Moves of the frame: on the strip, and in the Frame panel. */
import { player } from "../project/player";
import { changeMove, confirmPlace, removeItem, shiftMove, snapToWords } from "../project/ops";
import { currentOutput, editOutput, gesture, report, set, useEditor } from "../project/store";
import { lengthOf, placeMoves, placeOutput, transcriptOf, type PlacedMove } from "../project/timeline";
import type { Clip, Frame, Move } from "../project/types";
import { addEffects, chooseMove, known, putMove, putPush, type Layer } from "./actions";
import { holdAndMove } from "./hold";
import { useWordAt } from "./Inserts";
import { Choice, clock, FileButton, Icon, Slider, Toggle } from "./ui";

const MAX_ZOOM = 4;
const closer = (f: Frame, by: number): Frame => ({ ...f, zoom: Math.min(MAX_ZOOM, f.zoom * by) });

export function MoveRow({ layer, pps, pad, view, centred }: { layer: Layer; pps: number; pad: number; view: [number, number]; centred: boolean }) {
  const itemId = useEditor((s) => s.itemId);
  if (!layer.moves.length) return null;

  const hold = (e: React.PointerEvent, { clip, move, start }: PlacedMove) => {
    if (e.button !== 0) return;
    const { project, transcripts } = useEditor.getState();
    const before = currentOutput(useEditor.getState())!;
    const words = transcriptOf(project!, transcripts, clip.media_id);
    const mouse = e.pointerType === "mouse" && !centred;
    if (mouse) e.stopPropagation();
    const x0 = e.clientX;
    let done = () => {};
    holdAndMove(e, mouse, {
      start: () => {
        done = gesture();
        set({ itemId: move.id, clipId: null });
        player.pause();
      },
      move: (ev) => {
        // It stays in its own clip.
        const within = (t: number) => Math.min(Math.max(t, clip.in_sec), clip.out_sec - 0.1);
        const at = within(snapToWords(words, within(move.at + (ev.clientX - x0) / pps), 8 / pps));
        editOutput(() => shiftMove(before, clip, move, at));
        player.seek(start + at - move.at);
      },
      end: () => done(),
    });
  };

  return (
    <div className="move-row" data-testid="move-row">
      {layer.moves.map((x) => {
        const { move } = x;
        const w = Math.max(20, (x.end - x.start) * pps);
        const on = move.id === itemId;
        return ((x.start * pps + w > view[0] && x.start * pps < view[1]) || on) && (
          <button key={move.id} type="button" className={`move-bar${on ? " selected" : ""}${move.check ? " check" : ""}`} style={{ left: pad + x.start * pps, width: w }}
            title="Move of the frame" data-item={move.id} data-testid="move-bar" onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => hold(e, x)} onClick={(e) => {
              e.stopPropagation();
              chooseMove(move.id);
            }}><Icon name="frame" size={12} /></button>
        );
      })}
    </div>
  );
}

/** The moves of a clip. `move` is the one that is in effect at the playhead. */
export function Moves({ clip, move }: { clip: Clip; move?: Move }) {
  const output = useEditor(currentOutput)!;
  const wordAt = useWordAt();
  const rows = placeMoves(placeOutput(output, known())).filter((x) => x.clip.id === clip.id);
  const own = rows.find((x) => x.move.id === move?.id)?.move;
  const change = (patch: Partial<Move>) => editOutput((o) => changeMove(o, own!.id, patch));
  if (output.loop) return null;
  return (
    <div className="stack" data-testid="moves">
      <h3>Moves</h3>
      <div className="row">
        <button type="button" onClick={() => putMove((f) => closer(f, 1.4))} data-testid="move-punch">Punch in</button>
        <button type="button" onClick={() => putPush((f) => closer(f, 1.06))} data-testid="move-push">Slow push</button>
        <button type="button" onClick={() => putMove((f) => f)} data-testid="move-add">New move</button>
        {move && <button type="button" onClick={() => putMove((_, first) => first)} data-testid="move-back">Back to the start</button>}
      </div>
      {own && (
        <div className="stack chosen" data-testid="move-chosen">
          {own.check && (
            <div className="stack check-note" data-testid="check-note">
              <p>The word it was on is not said in this take, so its place is a guess.</p>
              <button type="button" onClick={() => editOutput((o) => confirmPlace(o, own.id))} data-testid="check-done">The place is right</button>
            </div>
          )}
          <p className="hint">Zoom and place above are where this move arrives.</p>
          <Toggle label="Lasts until the next move" id="move-until" value={own.duration === "next"}
            onChange={(next) => change({ duration: next ? "next" : Math.min(3, lengthOf(clip, own)) })} />
          {own.duration !== "next" && <Slider label="Takes" id="move-time" value={own.duration} min={0} max={Math.max(3, own.duration)} step={0.05}
            show={own.duration ? `${own.duration.toFixed(2)} s` : "a hard cut"} onChange={(duration) => change({ duration })} />}
          {own.duration !== 0 && <Choice id="move-curve" value={own.curve} options={[["smooth", "Smooth"], ["out", "Fast start"], ["linear", "Even"]]} onChange={(curve) => change({ curve })} />}
          <div className="row">
            <FileButton id="move-sound" accept="audio/*" onFiles={(f) => void addEffects(f, { clip: clip.id, at: own.at }).catch(report)}>Add a sound</FileButton>
            <button type="button" onClick={() => {
              editOutput((o) => removeItem(o, own.id));
              set({ itemId: null });
            }} data-testid="move-remove"><Icon name="trash" size={16} />Remove</button>
          </div>
        </div>
      )}
      {rows.length > 0 && (
        <div>
          {rows.map(({ move: x, start }) => {
            const word = wordAt({ clip: clip.id, at: x.at });
            return (
              <button key={x.id} type="button" className={`take${x.id === own?.id ? " active" : ""}`} aria-pressed={x.id === own?.id} onClick={() => chooseMove(x.id)} data-testid="move-item">
                <Icon name="frame" size={14} />
                <span className="cut-off">{x.frame.zoom.toFixed(2)}×</span>
                {x.check ? <small className="to-check">check</small> : word && <small className="cut-off word">{word}</small>}
                <time>{clock(start, true)}</time>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
