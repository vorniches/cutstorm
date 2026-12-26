/** What is said: to correct it, or to pick the sentences for a short. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Segment } from "../captions/types";
import { player, usePlayer } from "../project/player";
import { retime, rewrite, splitSegment } from "../project/ops";
import { useUploads } from "../project/media";
import { currentOutput, editTrackSegments, editTranscript, set, useEditor } from "../project/store";
import { outputCaptions, placeOutput, transcriptOf } from "../project/timeline";
import type { Media } from "../project/types";
import { makeShort } from "./actions";
import { Recognise } from "./Speech";
import { clock, Icon } from "./ui";

/** The transcript of the source, to choose from. */
export function PickWords() {
  const project = useEditor((s) => s.project)!;
  const sourceId = useEditor((s) => s.sourceId);
  const media = useEditor((s) => (s.sourceId ? s.media[s.sourceId] : null));
  const transcripts = useEditor((s) => s.transcripts);
  const uploading = useUploads((s) => (sourceId ? s[sourceId] : undefined));
  const [range, setRange] = useState<[number, number] | null>(null);
  useEffect(() => setRange(null), [sourceId]);
  if (!sourceId || !media) return null;
  if (uploading && uploading.state !== "done") return <p className="hint">The words will be here when the upload is finished.</p>;
  const list = transcriptOf(project, transcripts, sourceId);
  if (!list.length) return media.has_audio ? <Recognise media={[media]} /> : <p className="hint">This video has no sound.</p>;
  const pick = (i: number) => {
    setRange((r) => (!r || r[0] !== r[1] ? [i, i] : r[0] === i ? null : [Math.min(r[0], i), Math.max(r[1], i)]));
    player.pause();
    player.seek(list[i].start);
  };
  return (
    <div className="words pick">
      {media.status === "pending" && <Recognise media={[media]} />}
      <div className="word-list" data-testid="words">
        {list.map((s, i) => (
          <button key={i} type="button" className={`sentence${range && i >= range[0] && i <= range[1] ? " picked" : ""}`} onClick={() => pick(i)} data-testid="sentence">
            <time>{clock(s.start)}</time><span>{s.text}</span>
          </button>
        ))}
      </div>
      <button type="button" className="primary wide" disabled={!range} data-testid="make-short" onClick={() => {
        makeShort(list[range![0]].start, list[range![1]].end);
        setRange(null);
        set({ panel: null });
      }}>
        {range ? `Make a short, ${clock(list[range[1]].end - list[range[0]].start)}` : "Pick the first and the last sentence"}
      </button>
    </div>
  );
}

/** The captions of the open video. */
export function EditWords() {
  const project = useEditor((s) => s.project)!;
  const output = useEditor(currentOutput);
  const media = useEditor((s) => s.media);
  const transcripts = useEditor((s) => s.transcripts);
  const placed = useMemo(() => (output ? placeOutput(output, media as Record<string, Media>) : []), [output, media]);
  const shown = useMemo(() => (output ? outputCaptions(project, output, transcripts, placed, media) : []), [project, output, transcripts, placed, media]);
  const active = usePlayer((s) => shown.findIndex((x) => s.time >= x.start && s.time <= x.end));
  const uploads = useUploads();
  const listEl = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!listEl.current?.contains(document.activeElement)) {
      listEl.current?.querySelector(".sentence.active")?.scrollIntoView({ block: "nearest" });
    }
  }, [active]);
  if (!output) return null;

  const used = [...new Set(output.clips.map((c) => c.media_id))].map((id) => media[id]).filter((m): m is Media => !!m);
  const wordless = output.captions.track === "clips"
    ? used.filter((m) => m.has_audio && !(m.id in uploads) && (m.status === "pending" || !transcriptOf(project, transcripts, m.id).length))
    : [];
  const seen = new Set<string>();

  return (
    <div className="words">
      {wordless.length > 0 && <Recognise media={wordless} />}
      <div className="word-list" ref={listEl} data-testid="words">
        {shown.map((s, i) => {
          const mediaId = placed.find((p) => p.clip.id === s.clip)?.clip.media_id;
          const own = mediaId ? transcriptOf(project, transcripts, mediaId) : project.track_segments[output.captions.track] ?? [];
          const key = `${mediaId}:${s.index}`;
          // A sentence cut in two is still one sentence of the transcript.
          if (seen.has(key) || !own[s.index]) return null;
          seen.add(key);
          const change = (f: (list: Segment[]) => Segment[]) => (mediaId ? editTranscript(mediaId, f) : editTrackSegments(output.captions.track, f));
          return <Sentence key={key} s={own[s.index]} active={i === active} at={s.start} offset={s.moved ? { start: s.moved, clip: { in_sec: 0 } } : placed.find((p) => p.clip.id === s.clip)} index={s.index} change={change} />;
        })}
        {!shown.length && !wordless.length && <p className="hint">Nothing is said here.</p>}
      </div>
    </div>
  );
}

function Sentence({ s, active, at, offset, index, change }: {
  s: Segment; active: boolean; at: number; offset?: { start: number; clip: { in_sec: number } }; index: number;
  change: (f: (list: Segment[]) => Segment[]) => void;
}) {
  const [text, setText] = useState(s.text);
  const [times, setTimes] = useState(false);
  useEffect(() => setText(s.text), [s.text]);
  const patch = (f: (x: Segment) => Segment) => change((list) => list.map((x, i) => (i === index ? f(x) : x)));
  const splitHere = () => {
    const { time } = usePlayer.getState();
    const source = offset ? offset.clip.in_sec + time - offset.start : time;
    change((list) => splitSegment(list, index, source));
  };
  const time = (which: "start" | "end") => (
    <input type="number" step={0.1} min={0} key={s[which]} defaultValue={s[which].toFixed(2)} aria-label={which === "start" ? "Starts at" : "Ends at"}
      data-testid={`segment-${which}`}
      onBlur={(e) => {
        const v = Number(e.target.value);
        if (Math.abs(v - s[which]) > 0.005) patch((x) => (which === "start" ? retime(x, v, x.end) : retime(x, x.start, v)));
      }} />
  );
  return (
    <div className={`sentence${active ? " active" : ""}`} data-testid="sentence">
      <button type="button" className="when" onClick={() => {
        player.seek(at + 0.01);
        setTimes(!times);
      }} aria-expanded={times}>{clock(at)}</button>
      <div className="said">
        <textarea rows={1} value={text} onChange={(e) => setText(e.target.value)} aria-label="Words"
          onFocus={() => { player.pause(); player.seek(at + 0.01); }}
          onBlur={() => text.trim() !== s.text.trim() && (text.trim() ? patch((x) => rewrite(x, text)) : setText(s.text))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              e.currentTarget.blur();
            }
          }} />
        {times && <div className="times">{time("start")}{time("end")}
          <button type="button" className="icon" onClick={splitHere} aria-label="Split at the playhead" data-testid="split-segment"><Icon name="split" size={16} /></button>
          <button type="button" className="icon" onClick={() => change((list) => list.filter((_, i) => i !== index))} aria-label="Delete these words" data-testid="delete-segment"><Icon name="trash" size={16} /></button>
        </div>}
      </div>
    </div>
  );
}
