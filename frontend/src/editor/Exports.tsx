import { useEffect, useRef, useState } from "react";
import { cancelExport, downloadUrl, listExports, listen, startExports } from "../project/api";
import { flush } from "../project/save";
import { notify, report, useEditor } from "../project/store";
import { placeOutput, durationOf } from "../project/timeline";
import type { ExportFormat, ExportRecord, GifQuality, Media } from "../project/types";
import { isPhone, useUploads } from "../project/media";
import { Thumb } from "./Strip";
import { Choice, Icon, length, size } from "./ui";

export function Exports({ chosen }: { chosen: string[] | null }) {
  const project = useEditor((s) => s.project)!;
  const media = useEditor((s) => s.media);
  const saving = useEditor((s) => s.saving);
  const uploads = useUploads();
  const [records, setRecords] = useState<Record<string, ExportRecord>>({});
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(chosen ?? project.outputs.map((o) => o.id)));
  const [format, setFormat] = useState<ExportFormat>("mp4");
  const [quality, setQuality] = useState<GifQuality>("medium");
  const [starting, setStarting] = useState(false);
  const started = useRef(new Set<string>());
  const { id } = project;

  const refresh = () => listExports(id).then((l) => setRecords(Object.fromEntries(l.map((r) => [r.id, r])))).catch(report);
  useEffect(() => listen("exports", (r: ExportRecord) => {
    if (r.project_id !== id) return;
    if (["done", "error", "cancelled"].includes(r.state)) void refresh();
    else setRecords((all) => ({ ...all, [r.id]: r }));
  }, () => void refresh()), [id]);
  useEffect(() => {
    if (saving === "saved") void refresh();
  }, [saving]);

  const running = Object.values(records).some((r) => r.state === "queued" || r.state === "running");
  const outputs = project.outputs.filter((o) => o.clips.length);
  const uploading = outputs.some((o) => ticked.has(o.id) && o.clips.some((c) => uploads[c.media_id] && uploads[c.media_id].state !== "done"));
  const wanted = outputs.filter((o) => ticked.has(o.id));
  const ready = outputs.filter((o) => records[o.id]?.state === "done");

  const start = async (ids: string[]) => {
    setStarting(true);
    try {
      if (!(await flush())) return notify("The computer cannot be reached. Try again when it is back.");
      ids.forEach((o) => started.current.add(o));
      const list = await startExports(id, ids, format, quality);
      setRecords((all) => ({ ...all, ...Object.fromEntries(list.map((r) => [r.id, r])) }));
    } catch (err) {
      report(err);
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="exports" data-testid="exports">
      <ul>
        {outputs.map((o) => {
          const r = records[o.id];
          const busy = r?.state === "queued" || r?.state === "running";
          const clip = o.clips[0];
          const m = media[clip.media_id];
          return (
            <li key={o.id} data-testid="export-row" data-state={r?.state ?? "none"}>
              <label className="export-pick">
                <input type="checkbox" checked={ticked.has(o.id)} onChange={() => setTicked((t) => {
                  const next = new Set(t);
                  if (!next.delete(o.id)) next.add(o.id);
                  return next;
                })} />
                {m && !m.is_audio_only && <Thumb m={m} t={clip.in_sec} style={{ width: 40, height: 56 }} />}
                <span><b>{o.name}</b><small>
                  {length(durationOf(placeOutput(o, media as Record<string, Media>)))}
                  {r?.state === "queued" && ", waiting"}
                  {r?.state === "running" && `, ${r.percent} %`}
                  {r?.state === "done" && `, ${size(r.bytes ?? 0)}${r.stale ? ", changed since" : ""}`}
                  {r?.state === "cancelled" && ", cancelled"}
                </small></span>
              </label>
              {busy && <button type="button" onClick={() => void cancelExport(o.id).catch(report)} data-testid="cancel-export">Cancel</button>}
              {r?.state === "done" && (
                <a className={`button${r.stale ? "" : " primary"}`} href={downloadUrl(id, o.id, r.format)} download data-testid="save-file"><Icon name="down" size={16} />Save</a>
              )}
              {busy && <progress max={100} value={r.state === "queued" ? 0 : r.percent} />}
              {r?.state === "error" && <p className="error">{r.error}</p>}
            </li>
          );
        })}
      </ul>
      <div className="stack">
        <Choice id="export-format" value={format} onChange={setFormat} options={[["mp4", "Video"], ["gif", "GIF"]]} />
        {format === "gif" && <Choice id="export-gif-quality" value={quality} onChange={setQuality} options={[["low", "Small"], ["medium", "Medium"], ["high", "Large"]]} />}
        {uploading && <p className="hint">The export can start when the upload is finished.</p>}
        <button type="button" className="primary wide" disabled={!wanted.length || uploading || starting} onClick={() => void start(wanted.map((o) => o.id))} data-testid="export-button">
          {wanted.length > 1 ? `Export ${wanted.length} videos` : "Export"}
        </button>
        {ready.length > 1 && !running && <a className="button wide" href={downloadUrl(id, null, records[ready[0].id].format)} download data-testid="save-all">Save all as a ZIP</a>}
        {isPhone() && <p className="hint">You can leave this page or lock the phone: the computer goes on. On an iPhone a saved video is in Files; open it there and choose Save Video to put it into Photos.</p>}
      </div>
    </div>
  );
}
