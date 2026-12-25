import { useEffect, useRef, useState } from "react";
import { player, usePlayer } from "../project/player";
import { redo, undo, useEditor } from "../project/store";
import { deleteClip, splitHere, trimToHere } from "./actions";
import type { useMarking } from "./Views";
import { Icon } from "./ui";

const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const KEYS: [string, string][] = [
  ["Space or K", "Play and pause"], ["J and L", "5 seconds back and forward"], ["Left and Right", "One frame"], ["Home and End", "Beginning and end"],
  ["I and O", "Cut: start and end a clip. Edit: trim to the playhead"], ["S or Enter", "Split"], ["Delete", "Delete the clip or the insert"],
  [`${mac ? "Cmd" : "Ctrl"} Z`, "Undo, with Shift redo"], ["Wheel", "Zoom the timeline"],
];

/** Typing in a field is not a shortcut. */
function typing(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLInputElement) return !["range", "checkbox", "color", "file"].includes(el.type);
  return el.isContentEditable || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
}

export function useKeys(marking: ReturnType<typeof useMarking>): void {
  const mark = useRef(marking);
  mark.current = marking;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        (e.shiftKey ? redo : undo)();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const { view, editedOn } = useEditor.getState();
      if (view === "export" || view === "home") return;
      const { time, duration } = usePlayer.getState();
      const seek = (t: number) => {
        player.pause();
        player.seek(t);
      };
      const { open, press } = mark.current;
      const change = (f: () => void) => () => !editedOn && f();
      const act: Record<string, () => void> = {
        " ": () => player.toggle(), k: () => player.toggle(), j: () => player.seek(time - 5), l: () => player.seek(time + 5),
        ArrowLeft: () => seek(time - 1 / 30), ArrowRight: () => seek(time + 1 / 30), Home: () => seek(0), End: () => seek(duration),
        i: change(() => (view === "cut" ? open === null && press() : view === "edit" && trimToHere("in"))),
        o: change(() => (view === "cut" ? open !== null && press() : view === "edit" && trimToHere("out"))),
        s: change(() => view === "edit" && splitHere()), Enter: change(() => view === "edit" && splitHere()),
        Delete: change(() => view !== "cut" && deleteClip()), Backspace: change(() => view !== "cut" && deleteClip()),
      };
      const f = act[e.key.length === 1 ? e.key.toLowerCase() : e.key];
      // Enter on a button presses the button.
      if (!f || (e.key === "Enter" && e.target instanceof HTMLButtonElement)) return;
      e.preventDefault();
      f();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

export function Help() {
  const [open, setOpen] = useState(false);
  return (
    <div className="help" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}>
      <button type="button" className="icon" onClick={() => setOpen(!open)} aria-label="Keyboard shortcuts" aria-expanded={open} data-testid="hotkeys-button"><Icon name="help" /></button>
      {open && <dl data-testid="hotkeys">{KEYS.map(([k, what]) => <div key={k}><dt>{k}</dt><dd>{what}</dd></div>)}</dl>}
    </div>
  );
}
