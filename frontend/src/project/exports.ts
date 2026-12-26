/** Exports of the open project: how they go, and starting them. */
import { create } from "zustand";
import { downloadUrl, listExports, listen, startExports } from "./api";
import { isPhone, useUploads } from "./media";
import { useRedraws } from "./live";
import { flush } from "./save";
import { useSettings } from "./settings";
import { notify, report, useEditor } from "./store";
import type { ExportFormat, ExportRecord, Output } from "./types";

export const useExports = create<{ records: Record<string, ExportRecord>; starting: boolean }>(() => ({ records: {}, starting: false }));

/** Exports to be saved when they are finished, by when they were queued. */
const toSave = new Map<string, number | undefined>();

export const isBusy = (r: ExportRecord | undefined) => r?.state === "queued" || r?.state === "running";
/** The file on the computer is what an export would give now. */
export const isFresh = (r: ExportRecord | undefined, format: ExportFormat) => r?.state === "done" && !r.stale && r.format === format;

function receive(list: ExportRecord[]): void {
  useExports.setState((s) => ({ records: { ...s.records, ...Object.fromEntries(list.map((r) => [r.id, r])) } }));
  for (const r of list) {
    if (isBusy(r) || !toSave.has(r.id) || toSave.get(r.id) !== r.queued_at) continue;
    toSave.delete(r.id);
    if (r.state === "error") notify(`“${r.name}” could not be exported: ${r.error}`);
    if (r.state !== "done") continue;
    // A phone saves a file only when it is asked to by a tap.
    if (isPhone()) notify(`“${r.name}” is ready to be saved.`);
    else {
      const a = document.createElement("a");
      a.href = downloadUrl(r.project_id, r.id, r.format);
      a.download = "";
      a.click();
      notify(`“${r.name}” is in your downloads.`);
    }
  }
}

/** Keep the records of a project up to date until the returned function is called. */
export function followExports(id: string): () => void {
  let live = true;
  const refresh = () => void listExports(id).then((l) => live && receive(l)).catch(report);
  const stop = listen("exports", (r: ExportRecord) => {
    if (r.project_id !== id) return;
    receive([r]);
    if (!isBusy(r)) refresh();
  }, refresh);
  // A saved change can make an export outdated.
  const unsubscribe = useEditor.subscribe((s, before) => {
    if (s.saving === "saved" && before.saving !== "saved") refresh();
  });
  window.addEventListener("cutstorm:watermark", refresh);
  return () => {
    live = false;
    stop();
    unsubscribe();
    window.removeEventListener("cutstorm:watermark", refresh);
    toSave.clear();
    useExports.setState({ records: {} });
  };
}

/** Why these cannot be exported yet. */
export function notYet(outputs: Output[]): string | null {
  const { media } = useEditor.getState();
  const uploads = useUploads.getState();
  const used = outputs.flatMap((o) => o.clips.map((c) => ({ id: c.media_id, words: o.captions.enabled && o.captions.track === "clips" })));
  if (used.some(({ id }) => uploads[id] && uploads[id].state !== "done")) return "The export can start when the upload is finished.";
  if (used.some(({ id, words }) => words && media[id]?.status === "pending")) {
    return "Speech is still being recognised. Export when it is done, or turn the captions off.";
  }
  if (Object.values(useRedraws.getState()).some((r) => !r.error && outputs.some((o) => o.id === r.output))) {
    return "A clip is being drawn with its new settings. The export can start when it is ready.";
  }
  return null;
}

export async function exportOutputs(outputs: Output[], save = false): Promise<void> {
  const problem = notYet(outputs);
  if (problem) return notify(problem);
  const { project } = useEditor.getState();
  if (!project || useExports.getState().starting) return;
  useExports.setState({ starting: true });
  try {
    if (!(await flush())) return notify("The computer cannot be reached. Try again when it is back.");
    const { format, gif_quality } = useSettings.getState().export;
    const list = await startExports(project.id, outputs.map((o) => o.id), format, gif_quality);
    if (save) for (const r of list) toSave.set(r.id, r.queued_at);
    receive(list);
  } catch (err) {
    report(err);
  } finally {
    useExports.setState({ starting: false });
  }
}
