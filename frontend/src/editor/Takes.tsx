/** Other recordings of the same words: choose which one stands in a clip. */
import { useEffect, useMemo, useState } from "react";
import type { Segment, Word } from "../captions/types";
import { findReadings } from "../project/api";
import { addFiles, useUploads } from "../project/media";
import { sameTake } from "../project/ops";
import { usePlayer } from "../project/player";
import { report, useEditor } from "../project/store";
import { transcriptOf } from "../project/timeline";
import type { Media, Take } from "../project/types";
import { chosenClip, putTake } from "./actions";
import { Recognise } from "./Speech";
import { clock, FileButton, Icon, length, More } from "./ui";

/** A longer clip is not one line. */
const MAX_WORDS = 1000;

const wordsOf = (list: Segment[]): Word[] => list.flatMap((s) => (s.words?.length ? s.words : [{ start: s.start, end: s.end, text: s.text }]));

type Row = Take & { score?: number };

export function TakesPanel() {
  const project = useEditor((s) => s.project)!;
  const { media, transcripts } = useEditor();
  const uploads = useUploads();
  useEditor((s) => s.clipId);
  usePlayer((s) => Math.floor(s.time * 4)); // the clip under the playhead
  const clip = chosenClip();
  const [found, setFound] = useState<{ key: string; rows: Row[] } | null>(null);

  const { media_id, in_sec, out_sec } = clip ?? { media_id: "", in_sec: 0, out_sec: 0 };
  const line = useMemo(
    () => wordsOf(transcriptOf(project, transcripts, media_id)).filter((w) => (w.start + w.end) / 2 > in_sec && (w.start + w.end) / 2 < out_sec),
    [project, transcripts, media_id, in_sec, out_sec],
  );
  const recordings = useMemo(
    () => project.sources.map((s) => ({ id: s.media_id, words: wordsOf(transcriptOf(project, transcripts, s.media_id)) })).filter((r) => r.words.length),
    [project, transcripts],
  );
  const key = `${media_id} ${in_sec} ${out_sec}`;
  const long = line.length > MAX_WORDS;
  useEffect(() => {
    if (!line.length || long) return;
    let live = true;
    const t = setTimeout(() => void Promise.all(
      recordings.map(async (r) => (await findReadings(line, r.words)).map((x): Row => ({ media_id: r.id, in_sec: x.in_sec, out_sec: x.out_sec, score: x.score }))),
    ).then((rows) => live && setFound({ key, rows: rows.flat() })).catch(report), 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key, line, long, recordings]);
  if (!clip) return null;

  // The one in use first, then those the clip remembers: their edges are chosen, the found ones are a guess.
  const rows: Row[] = [{ media_id, in_sec, out_sec }];
  for (const t of [...clip.takes, ...(found?.key === key ? found.rows : [])]) {
    const m = media[t.media_id];
    if (m && !rows.some((r) => sameTake(r, t))) rows.push({ ...t, out_sec: Math.min(t.out_sec, m.duration) });
  }
  const place = (t: Take) => project.sources.findIndex((s) => s.media_id === t.media_id);
  const sorted = [...rows].sort((a, b) => place(a) - place(b) || a.in_sec - b.in_sec);
  const nameOf = (t: Take) => project.sources[place(t)]?.name ?? "Video";
  const choose = (take: Take) => putTake(clip, take, sorted.filter((r) => !sameTake(r, take)));

  const inUse = new Set(project.outputs.flatMap((o) => o.clips.map((c) => c.media_id)));
  const others = project.sources.map((s) => media[s.media_id]).filter((m): m is Media => !!m && !rows.some((r) => r.media_id === m.id));
  const wordless = others.filter((m) => m.has_audio && !(uploads[m.id] && uploads[m.id].state !== "done") && !inUse.has(m.id)
    && (m.status === "pending" || !transcriptOf(project, transcripts, m.id).length));

  return (
    <div className="stack" data-testid="takes">
      <div>
        {sorted.map((t) => {
          const active = sameTake(t, clip);
          return (
            <button key={`${t.media_id} ${t.in_sec}`} type="button" className={`take${active ? " active" : ""}`} aria-pressed={active} onClick={() => choose(t)} data-testid="take">
              <Icon name="play" size={12} />
              <span className="cut-off">{nameOf(t)}</span>
              <small>{t.score !== undefined && t.score < 0.9 ? "other words, " : ""}at {clock(t.in_sec)}</small>
              <time>{length(t.out_sec - t.in_sec)}</time>
            </button>
          );
        })}
      </div>
      {rows.length === 1 && (
        <p className="hint">{long ? "This clip is long. Split it, and the takes of each part can be chosen."
          : line.length ? "Record these words again, as many times as you like and in one file if you want. Every reading appears here."
            : "This clip has no words to look for. Any file can still take its place."}</p>
      )}
      {wordless.length > 0 && <Recognise media={wordless} />}
      <FileButton id="add-recording" className="wide" onFiles={(f) => void addFiles(f).catch(report)}><Icon name="plus" size={16} />Add a recording</FileButton>
      {others.length > 0 && (
        <More title="Use a whole file">
          <div>{others.map((m) => (
            <button key={m.id} type="button" className="take" onClick={() => choose({ media_id: m.id, in_sec: 0, out_sec: m.duration })} data-testid="whole-file">
              <Icon name="play" size={12} /><span className="cut-off">{m.name ?? "Video"}</span><time>{length(m.duration)}</time>
            </button>
          ))}</div>
        </More>
      )}
    </div>
  );
}
