import { useState } from "react";
import { LANGUAGES, PINNED_LANGUAGES } from "../languages";
import { cancelTranscribe, transcribe } from "../project/api";
import { keepSpeechSettings, speechSettings, watchMedia } from "../project/media";
import { receiveMedia, report, useEditor } from "../project/store";
import type { Media } from "../project/types";
import { Toggle } from "./ui";

export const QUALITY = [["large-v3", "Best"], ["small", "Fast"], ["tiny", "Draft"]] as const;

export function SpeechChoice({ toggle = false }: { toggle?: boolean }) {
  const [speech, setSpeech] = useState(speechSettings);
  const change = (patch: Partial<typeof speech>) => {
    const next = { ...speech, ...patch };
    keepSpeechSettings(next);
    setSpeech(next);
  };
  return (
    <div className="stack" data-testid="speech">
      {toggle && <Toggle label="Captions" hint="Recognise speech after the upload" value={speech.on} onChange={(on) => change({ on })} id="generate-subs-toggle" />}
      {(speech.on || !toggle) && (
        <div className="pair-fields">
          <label>Language
            <select value={speech.language} onChange={(e) => change({ language: e.target.value })} data-testid="language-select">
              <option value="auto">Detect</option>
              {[true, false].map((pinned) => (
                <optgroup key={String(pinned)} label={pinned ? "Best supported" : "Others"}>
                  {LANGUAGES.filter((l) => PINNED_LANGUAGES.has(l.code) === pinned).map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <label>Quality
            <select value={speech.model} onChange={(e) => change({ model: e.target.value })} data-testid="model-select">
              {QUALITY.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

/** Starts the recognition of all these videos, or shows how it goes. */
export function Recognise({ media }: { media: Media[] }) {
  const readonly = useEditor((s) => !!s.editedOn);
  const pending = media.filter((m) => m.status === "pending");
  const idle = media.filter((m) => m.status !== "pending");
  const failed = idle.find((m) => m.status === "error");
  const start = async () => {
    const { language, model } = speechSettings();
    try {
      for (const m of idle) {
        const { started } = await transcribe(m.id, language, model);
        if (started) receiveMedia({ ...m, status: "pending", percent: 0, speech: null, segments: [] });
      }
      watchMedia();
    } catch (err) {
      report(err);
    }
  };
  return (
    <div className="stack">
      {pending.map((m) => (
        <div className="hint" data-testid="transcribing" key={m.id}>
          <progress max={100} value={m.percent ?? 0} />
          <span>Recognising speech{media.length > 1 && ` in ${m.name}`}{m.percent ? `, ${m.percent} %` : ""}</span>
          <button type="button" onClick={() => void cancelTranscribe(m.id).catch(report)}>Stop</button>
        </div>
      ))}
      {idle.length > 0 && <>
        {failed && <p className="error">Recognition failed: {failed.error}</p>}
        {!failed && idle.some((m) => m.status === "stale") && <p className="hint">Recognition was interrupted.</p>}
        {!failed && idle.length === 1 && idle[0].speech === "none_found" && <p className="hint" data-testid="no-speech">No speech was found here. Check the language, or try again.</p>}
        {media.length > idle.length || idle.length > 1 ? <p className="hint">{idle.length === 1 ? "One video has" : `${idle.length} videos have`} no words yet.</p> : null}
        <SpeechChoice />
        <button type="button" className="wide" onClick={() => void start()} disabled={readonly} data-testid="recognise">Recognise speech</button>
      </>}
    </div>
  );
}
