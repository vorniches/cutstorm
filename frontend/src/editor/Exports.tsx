import { useState } from "react";
import { cancelExport, downloadUrl } from "../project/api";
import { exportOutputs, isBusy, isFresh, notYet, useExports } from "../project/exports";
import { isPhone, useUploads } from "../project/media";
import { useRedraws } from "../project/live";
import { keepSettings, useSettings } from "../project/settings";
import { report, useEditor } from "../project/store";
import { durationOf, placeOutput } from "../project/timeline";
import type { Media, Output } from "../project/types";
import { SettingsButton } from "./Settings";
import { Thumb } from "./Strip";
import { Choice, Icon, length, size, Sure, useWide } from "./ui";

/** One press: exports the video as last time and saves it. */
export function ExportOne({ output, label = false }: { output: Output; label?: boolean }) {
  const r = useExports((s) => s.records[output.id]);
  const starting = useExports((s) => s.starting);
  const { format } = useSettings((s) => s.export);
  if (!output.clips.length) return null;
  const look = label ? "" : "icon";
  if (isBusy(r)) {
    return <Sure className="percent" question="Stop?" id="export-one-busy" onYes={() => void cancelExport(output.id).catch(report)}>{r.state === "queued" ? "Waiting" : `${r.percent} %`}</Sure>;
  }
  if (isFresh(r, format)) {
    return <a className={`button done ${look}`} href={downloadUrl(r.project_id, output.id, format)} download aria-label={`Save ${output.name}`} title="Save the finished video" data-testid="save-one"><Icon name="down" size={18} />{label && "Save"}</a>;
  }
  return (
    <button type="button" className={look} disabled={starting} onClick={() => void exportOutputs([output], true)}
      aria-label={`Export ${output.name}`} title={`Export this video as ${format === "gif" ? "a GIF" : "MP4"}`} data-testid="export-one"><Icon name="export" size={18} />{label && "Export"}</button>
  );
}

export function Exports() {
  const project = useEditor((s) => s.project)!;
  const media = useEditor((s) => s.media);
  const wide = useWide();
  useUploads();
  useRedraws();
  const { records, starting } = useExports();
  const { format, gif_quality } = useSettings((s) => s.export);
  // Until the user picks: everything that has no finished file yet.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const outputs = project.outputs.filter((o) => o.clips.length);
  const ticked = picked ?? new Set(outputs.filter((o) => !isFresh(records[o.id], format)).map((o) => o.id));

  const running = outputs.some((o) => isBusy(records[o.id]));
  const wanted = outputs.filter((o) => ticked.has(o.id) && !isBusy(records[o.id]));
  const problem = notYet(wanted);
  const ready = outputs.filter((o) => records[o.id]?.state === "done" && records[o.id].format === format);

  return (
    <div className="exports" data-testid="exports">
      <ul>
        {outputs.map((o) => {
          const r = records[o.id];
          const busy = isBusy(r);
          const clip = o.clips[0];
          const m = media[clip.media_id];
          return (
            <li key={o.id} data-testid="export-row" data-state={r?.state ?? "none"}>
              <label className="export-pick">
                <input type="checkbox" checked={ticked.has(o.id)} onChange={() => {
                  const next = new Set(ticked);
                  if (!next.delete(o.id)) next.add(o.id);
                  setPicked(next);
                }} />
                {m && !m.is_audio_only && <Thumb m={m} t={clip.in_sec} style={{ width: 40, height: 56 }} />}
                <span><b>{o.name}</b><small>
                  {length(durationOf(placeOutput(o, media as Record<string, Media>)))}
                  {r?.state === "queued" && ", waiting"}
                  {r?.state === "running" && `, ${r.stage ? `${r.stage}, ` : ""}${r.percent} %`}
                  {r?.state === "done" && `, ${size(r.bytes ?? 0)}${r.stale ? ", changed since" : ""}`}
                  {r?.state === "cancelled" && ", cancelled"}
                </small></span>
              </label>
              {busy && <button type="button" onClick={() => void cancelExport(o.id).catch(report)} data-testid="cancel-export">Cancel</button>}
              {r?.state === "done" && (
                <a className={`button${r.stale ? "" : " done"}`} href={downloadUrl(project.id, o.id, r.format)} download data-testid="save-file"><Icon name="down" size={16} />Save</a>
              )}
              {!busy && outputs.length > 1 && !isFresh(r, format) && <ExportOne output={o} label />}
              {busy && <progress max={100} value={r.state === "queued" ? 0 : r.percent} />}
              {r?.state === "error" && <p className="error">{r.error}</p>}
            </li>
          );
        })}
      </ul>
      <div className="stack">
        <Choice id="export-format" value={format} onChange={(v) => keepSettings({ export: { format: v, gif_quality } })} options={[["mp4", "Video"], ["gif", "GIF"]]} />
        {format === "gif" && <Choice id="export-gif-quality" value={gif_quality} onChange={(v) => keepSettings({ export: { format, gif_quality: v } })} options={[["low", "Small"], ["medium", "Medium"], ["high", "Large"]]} />}
        {problem && <p className="hint">{problem}</p>}
        <button type="button" className="primary wide" disabled={!wanted.length || !!problem || starting} onClick={() => {
          setPicked(null);
          void exportOutputs(wanted);
        }} data-testid="export-button">
          {wanted.length > 1 ? `Export ${wanted.length} videos` : "Export"}
        </button>
        {ready.length > 1 && !running && <a className="button wide" href={downloadUrl(project.id, null, format)} download data-testid="save-all">Save all as a ZIP</a>}
        {!wide && <SettingsButton label />}
        {isPhone() && <p className="hint">You can leave this page or lock the phone: the computer goes on. On an iPhone a saved video is in Files; open it there and choose Save Video to put it into Photos.</p>}
      </div>
    </div>
  );
}
