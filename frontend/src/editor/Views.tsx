/** Cut, Join and Edit: what is under (or beside) the video. */
import { useEffect, useMemo, useRef, useState } from "react";
import { changeOutput, duplicateOutput, moveClip, removeOutput, removeSource, snapToWords, trim } from "../project/ops";
import { chooseAgain, useUploads } from "../project/media";
import { player, usePlayer } from "../project/player";
import { currentOutput, edit, editOutput, gesture, set, useEditor } from "../project/store";
import { durationOf, placeOutput, transcriptOf } from "../project/timeline";
import type { Media, Output } from "../project/types";
import { addMedia, addMore, copyClip, deleteClip, go, known, makeShort, moveBy, splitHere, trimToHere } from "./actions";
import { ExportOne } from "./Exports";
import { LinkImport } from "./Home";
import { usePlaced } from "./Stage";
import { Strip, Thumb, type Mark } from "./Strip";
import { clock, FileButton, Icon, length, Sure, Tool } from "./ui";

// ---------- sources ----------

export function UploadNote({ id }: { id: string }) {
  const u = useUploads((s) => s[id]);
  if (!u || u.state === "done") return null;
  if (u.state === "lost") {
    return (
      <div className="upload" data-testid="upload-lost">
        <FileButton id="choose-again" multiple={false} onFiles={([f]) => void chooseAgain(id, f)}>Choose “{u.name}” again to finish uploading</FileButton>
      </div>
    );
  }
  const pct = Math.floor((u.received / u.size) * 100);
  return <div className="upload" data-testid="upload"><progress max={100} value={pct} /><small>{u.state === "waiting" ? "Waiting to upload" : `Uploading, ${pct} %`}</small></div>;
}

export function Uploads() {
  const sources = useEditor((s) => s.project!.sources);
  return <>{sources.map((s) => <UploadNote key={s.media_id} id={s.media_id} />)}</>;
}

export function SourceTabs() {
  const project = useEditor((s) => s.project)!;
  const sourceId = useEditor((s) => s.sourceId);
  const media = useEditor((s) => s.media);
  const many = project.sources.length > 1;
  return (
    <div className="sources">
      {many && project.sources.map((s) => {
        const m = media[s.media_id];
        return (
          <button key={s.media_id} type="button" className={`source${s.media_id === sourceId ? " active" : ""}`} onClick={() => {
            player.pause();
            usePlayer.setState({ time: 0 });
            set({ sourceId: s.media_id });
          }} data-testid="source">
            {m && !m.is_audio_only && <Thumb m={m} t={0} style={{ width: 32, height: 32 }} />}
            <span className="cut-off">{s.name ?? "Video"}</span>
          </button>
        );
      })}
      <FileButton id="add-files" className={many ? "icon" : "text"} onFiles={(f) => void addMore(f)}><Icon name="plus" size={18} /><span className={many ? "sr" : ""}>Add another video</span></FileButton>
      {many && sourceId && (
        <Sure className="icon" question="Remove with its shorts?" id="remove-source" onYes={() => {
          edit((p) => removeSource(p, sourceId));
          set({ sourceId: useEditor.getState().project!.sources[0]?.media_id ?? null });
        }}><Icon name="trash" size={16} /></Sure>
      )}
    </div>
  );
}

// ---------- cut ----------

/** Outputs that are one part of the source, to be shown on its strip. All of it is not a part. */
function marksOf(outputs: Output[], source: Media | null): Mark[] {
  return outputs.filter((o) => o.clips.length === 1 && o.clips[0].media_id === source?.id)
    .filter((o) => o.clips[0].out_sec - o.clips[0].in_sec < source!.duration - 0.1)
    .map((o) => ({ id: o.id, from: o.clips[0].in_sec, to: o.clips[0].out_sec, label: o.name }));
}

export function CutStrip({ open }: { open: number | null }) {
  const project = useEditor((s) => s.project)!;
  const { sourceId, outputId, media, transcripts } = useEditor();
  const placed = usePlaced();
  const source = (sourceId && media[sourceId]) || null;
  const marks = useMemo(() => marksOf(project.outputs, source), [project.outputs, source]);
  const drag = useTrim((id, edge, at, pixel) => {
    const snapped = sourceId ? snapToWords(transcriptOf(project, transcripts, sourceId), at, 8 * pixel) : at;
    edit((p) => changeOutput(p, id, (o) => trim(o, o.clips[0].id, edge, snapped, media[sourceId!]!.duration)));
    const c = useEditor.getState().project!.outputs.find((o) => o.id === id)!.clips[0];
    player.seek(edge === "in" ? c.in_sec : c.out_sec);
  });
  return <Strip placed={placed} media={media} centred={false} marks={marks} selected={outputId} onSelect={(id) => id !== "source" && set({ outputId: id })} open={open} {...drag} />;
}

function useTrim(onTrim: (id: string, edge: "in" | "out", at: number, pixel: number) => void, after?: (id: string, edge: "in" | "out") => void) {
  const done = useRef<(() => void) | null>(null);
  return {
    onTrim: (id: string, edge: "in" | "out", at: number, pixel: number) => {
      done.current ??= gesture();
      onTrim(id, edge, at, pixel);
    },
    onTrimEnd: (id: string, edge: "in" | "out") => {
      done.current?.();
      done.current = null;
      after?.(id, edge);
    },
  };
}

/** Marks the beginning, then the end, while the video goes on. */
export function useMarking(): { open: number | null; press: () => void; cancel: () => void } {
  const sourceId = useEditor((s) => s.sourceId);
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => setOpen(null), [sourceId]);
  return {
    open,
    cancel: () => setOpen(null),
    press: () => {
      const { time } = usePlayer.getState();
      if (open === null) return setOpen(time);
      makeShort(open, time);
      setOpen(null);
    },
  };
}

export function MarkButton({ marking }: { marking: ReturnType<typeof useMarking> }) {
  const ready = useEditor((s) => !!(s.sourceId && s.media[s.sourceId]) && !s.editedOn);
  const time = usePlayer((s) => s.time);
  return (
    <div className="mark-row">
      <button type="button" className={`big wide ${marking.open === null ? "primary" : "stop"}`} onClick={marking.press} disabled={!ready} data-testid="mark-button">
        {marking.open === null ? "Start clip here" : `End clip here, ${clock(Math.abs(time - marking.open), true)}`}
      </button>
      {marking.open !== null && <button type="button" className="icon big" onClick={marking.cancel} aria-label="Never mind" data-testid="mark-cancel"><Icon name="close" /></button>}
    </div>
  );
}

export function OutputList({ onOpen }: { onOpen: (id: string) => void }) {
  const project = useEditor((s) => s.project)!;
  const { outputId, media, view, editedOn } = useEditor();
  return (
    <ul className="outputs" data-testid="outputs">
      {project.outputs.map((o) => {
        const m = o.clips[0] && media[o.clips[0].media_id];
        const active = o.id === outputId;
        const about = <small>{length(durationOf(placeOutput(o, media as Record<string, Media>)))}{o.clips.length > 1 && `, ${o.clips.length} clips`}</small>;
        return (
          <li key={o.id} className={active ? "active" : ""} data-testid="output">
            <button type="button" className="output" aria-label={active ? `Edit ${o.name}` : undefined} onClick={() => {
              if (view === "cut" && !active && o.clips[0]) {
                set({ outputId: o.id, sourceId: o.clips[0].media_id });
                requestAnimationFrame(() => player.seek(o.clips[0].in_sec));
              } else onOpen(o.id);
            }}>
              {m && !m.is_audio_only ? <Thumb m={m} t={o.clips[0].in_sec} style={{ width: 36, height: 48 }} /> : <div className="thumb" style={{ width: 36, height: 48 }} />}
              {!active && <span><b className="cut-off">{o.name}</b>{about}</span>}
            </button>
            {active && (
              <label className="rename"><input value={o.name} maxLength={200} disabled={!!editedOn} aria-label="Name of the video" data-testid="rename-output"
                onChange={(e) => editOutput((x) => ({ ...x, name: e.target.value }), o.id)}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />{about}</label>
            )}
            <ExportOne output={o} />
            {active && <div className="output-tools">
              {view === "cut" && <button type="button" className="text" onClick={() => onOpen(o.id)} data-testid="open-output"><Icon name="edit" size={16} />Edit</button>}
              <button type="button" className="text" disabled={!!editedOn} onClick={() => edit((p) => duplicateOutput(p, o.id))} data-testid="copy-output"><Icon name="copy" size={16} />Copy</button>
              <button type="button" className="text" disabled={!!editedOn} onClick={() => {
                edit((p) => removeOutput(p, o.id));
                set({ outputId: useEditor.getState().project!.outputs[0]?.id ?? null });
              }} data-testid="delete-output"><Icon name="trash" size={16} />Delete</button>
            </div>}
          </li>
        );
      })}
      {!project.outputs.length && <li className="hint">Play the video and mark the parts you want. Each becomes a short.</li>}
    </ul>
  );
}

// ---------- join ----------

export function Tiles() {
  const output = useEditor(currentOutput);
  const { media, clipId } = useEditor();
  const [drag, setDrag] = useState<{ id: string; x: number; y: number } | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const uploads = useUploads();
  if (!output) return null;
  const at = output.clips.findIndex((c) => c.id === clipId);

  /** Hold a tile, then move it. A mouse need not wait. */
  const hold = (e: React.PointerEvent, id: string) => {
    if (e.button !== 0 || useEditor.getState().editedOn) return;
    const target = e.currentTarget as HTMLElement;
    const { pointerId, clientX: x0, clientY: y0, pointerType } = e;
    let live = false;
    let done: (() => void) | null = null;
    const start = () => {
      live = true;
      done = gesture();
      target.setPointerCapture(pointerId);
      navigator.vibrate?.(15);
      setDrag({ id, x: 0, y: 0 });
    };
    const timer = pointerType === "mouse" ? undefined : setTimeout(start, 350);
    // Once a tile is held the page must not scroll under it.
    const still = (t: TouchEvent) => live && t.preventDefault();
    const move = (m: PointerEvent) => {
      const far = Math.hypot(m.clientX - x0, m.clientY - y0);
      if (!live) {
        if (pointerType === "mouse" && far > 5) start();
        else if (far > 10) end();
        return;
      }
      setDrag({ id, x: m.clientX - x0, y: m.clientY - y0 });
      const over = [...grid.current!.querySelectorAll<HTMLElement>("[data-tile]")].find((t) => {
        if (t.dataset.tile === id) return false;
        const r = t.getBoundingClientRect();
        return m.clientX > r.left && m.clientX < r.right && m.clientY > r.top && m.clientY < r.bottom;
      });
      grid.current!.querySelectorAll(".over").forEach((t) => t !== over && t.classList.remove("over"));
      over?.classList.add("over");
    };
    const end = (u?: PointerEvent) => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      target.removeEventListener("touchmove", still);
      const over = grid.current?.querySelector<HTMLElement>(".over");
      over?.classList.remove("over");
      if (live && over && u?.type === "pointerup") {
        editOutput((o) => moveClip(o, id, o.clips.findIndex((c) => c.id === over.dataset.tile)));
      }
      if (live) {
        // Letting go is not a click.
        const swallow = (c: Event) => c.stopPropagation();
        target.addEventListener("click", swallow, true);
        setTimeout(() => target.removeEventListener("click", swallow, true));
      }
      setDrag(null);
      done?.();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    target.addEventListener("touchmove", still, { passive: false });
  };

  return (
    <div className="join">
      <div className="tiles" ref={grid} data-testid="tiles">
        {output.clips.map((c, i) => {
          const m = media[c.media_id];
          const u = uploads[c.media_id];
          return (
            <button key={c.id} type="button" data-tile={c.id} data-testid="tile" className={`tile${c.id === clipId ? " active" : ""}${drag?.id === c.id ? " held" : ""}`}
              style={drag?.id === c.id ? { transform: `translate(${drag.x}px, ${drag.y}px) scale(1.05)` } : undefined}
              onPointerDown={(e) => hold(e, c.id)} onContextMenu={(e) => e.preventDefault()}
              onClick={() => {
                set({ clipId: c.id === clipId ? null : c.id });
                const p = placeOutput(output, known())[i];
                if (p) player.seek(p.start);
              }}>
              {m && !m.is_audio_only && <Thumb m={m} t={c.in_sec} />}
              <i>{i + 1}</i><small>{clock(c.out_sec - c.in_sec, true)}</small>
              {u && u.state !== "done" && <progress max={u.size} value={u.received} />}
            </button>
          );
        })}
        <FileButton id="add-files" className="tile add" onFiles={(f) => void addMore(f)}><Icon name="plus" size={28} /><span>Add</span></FileButton>
      </div>
      {at >= 0 && (
        <div className="tools" data-testid="tile-tools">
          <Tool icon="left" label="Left" onClick={() => moveBy(clipId!, -1)} disabled={at === 0} id="move-left" />
          <Tool icon="right" label="Right" onClick={() => moveBy(clipId!, 1)} disabled={at === output.clips.length - 1} id="move-right" />
          <Tool icon="split" label="Trim" onClick={() => {
            const start = placeOutput(output, known())[at].start;
            const id = clipId;
            go("edit", { clipId: id });
            requestAnimationFrame(() => player.seek(start));
          }} id="tile-trim" />
          <Tool icon="copy" label="Copy" onClick={copyClip} id="tile-copy" />
          <Tool icon="trash" label="Delete" onClick={deleteClip} id="tile-delete" />
        </div>
      )}
      <LinkImport onMedia={addMedia} />
    </div>
  );
}

// ---------- edit ----------

export function EditStrip({ centred, showSound }: { centred: boolean; showSound: boolean }) {
  const project = useEditor((s) => s.project)!;
  const output = useEditor(currentOutput);
  const { media, clipId, transcripts } = useEditor();
  const placed = usePlaced();
  const drag = useTrim((id, edge, at, pixel) => {
    const o = currentOutput(useEditor.getState())!;
    const clip = o.clips.find((c) => c.id === id)!;
    const list = transcriptOf(project, transcripts, clip.media_id);
    editOutput((x) => trim(x, id, edge, snapToWords(list, at, 8 * pixel), media[clip.media_id]?.duration ?? clip.out_sec));
    const now = currentOutput(useEditor.getState())!;
    const i = now.clips.findIndex((c) => c.id === id);
    // The new plan reaches the player with the next render.
    requestAnimationFrame(() => player.peek(i, edge === "in" ? now.clips[i].in_sec : now.clips[i].out_sec - 0.02));
  }, (id, edge) => requestAnimationFrame(() => {
    const p = placeOutput(currentOutput(useEditor.getState())!, known()).find((x) => x.clip.id === id);
    if (p) player.seek(edge === "in" ? p.start : p.end - 0.04);
  }));
  if (!output) return null;
  return (
    <Strip placed={placed} media={media} centred={centred} selected={output.loop ? null : clipId} onSelect={(id) => set({ clipId: id })} {...drag}
      output={output} showSound={showSound} linked={(id) => project.sources.find((s) => s.media_id === id)?.linked_tracks ?? []} />
  );
}

export function EditTools({ panels }: { panels: boolean }) {
  const { panel, editedOn } = useEditor();
  const output = useEditor(currentOutput);
  const none = !output?.clips.length || !!editedOn;
  const tab = (name: NonNullable<typeof panel>) => () => set({ panel: panel === name ? null : name });
  return (
    <div className="tools" data-testid="edit-tools">
      <Tool icon="split" label="Split" onClick={splitHere} disabled={none || output!.loop} />
      <Tool icon="trash" label="Delete" onClick={deleteClip} disabled={none} id="tool-delete" />
      {panels && <>
        <Tool icon="frame" label="Frame" onClick={tab("frame")} active={panel === "frame"} disabled={none} />
        <Tool icon="text" label="Captions" onClick={tab("captions")} active={panel === "captions"} disabled={none} />
        <Tool icon="words" label="Words" onClick={tab("words")} active={panel === "words"} disabled={none} />
        <Tool icon="sound" label="Sound" onClick={tab("sound")} active={panel === "sound"} disabled={none} />
      </>}
      <Tool icon="pauses" label="Pauses" onClick={tab("pauses")} active={panel === "pauses"} disabled={none} />
      <Tool icon="start" label="Start here" onClick={() => trimToHere("in")} disabled={none} id="trim-in-here" />
      <Tool icon="end" label="End here" onClick={() => trimToHere("out")} disabled={none} id="trim-out-here" />
      <Tool icon="copy" label="Copy" onClick={copyClip} disabled={none} />
      <FileButton id="add-clips" className="tool" onFiles={(f) => void addMore(f)}><Icon name="plus" /><span>Add</span></FileButton>
    </div>
  );
}
