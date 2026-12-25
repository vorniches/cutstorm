import { useEffect, useRef, useState } from "react";
import { cancelImport, deleteProject, getStorage, importLink, listen, listProjects, sweepStorage, type ProjectSummary, type Storage } from "../project/api";
import { isPhone } from "../project/media";
import { openProject } from "../project/save";
import { report, useEditor } from "../project/store";
import { newId } from "../project/types";
import { addressOf } from "../project/save";
import { startWith, startWithMedia } from "./actions";
import { SpeechChoice } from "./Speech";
import { Thumb } from "./Strip";
import { clock, FileButton, Icon, size, Sure } from "./ui";

export function LinkImport({ onMedia }: { onMedia: (id: string) => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [job, setJob] = useState<string | null>(null);
  const [percent, setPercent] = useState<number | null>(null);
  const run = async () => {
    const id = newId();
    setJob(id);
    setPercent(null);
    const stop = listen(id, (m) => typeof m.percent === "number" && setPercent(m.percent));
    try {
      await onMedia(await importLink(url.trim(), id));
      setUrl("");
    } catch (err) {
      if ((err as { status?: number }).status !== 499) report(err);
    } finally {
      stop();
      setJob(null);
    }
  };
  return (
    <form className="link" onSubmit={(e) => {
      e.preventDefault();
      if (url.trim() && !job) void run();
    }}>
      <input type="url" placeholder="Or paste a link" value={url} onChange={(e) => setUrl(e.target.value)} disabled={!!job} data-testid="url-input" autoComplete="off" />
      {job
        ? <button type="button" onClick={() => void cancelImport(job).catch(report)} data-testid="url-cancel">{percent != null ? `${Math.round(percent)} %, stop` : "Stop"}</button>
        : <button type="submit" disabled={!url.trim()} data-testid="url-import">Get it</button>}
    </form>
  );
}

export function Home() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [storage, setStorage] = useState<Storage | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  const refresh = () => {
    void listProjects().then((p) => alive.current && setProjects(p)).catch(report);
    if (!isPhone()) void getStorage().then((s) => alive.current && setStorage(s)).catch(() => {});
  };
  useEffect(() => {
    alive.current = true;
    refresh();
    return () => void (alive.current = false);
  }, []);

  const open = async (id: string) => {
    setOpening(id);
    try {
      await openProject(id);
      history.pushState(null, "", addressOf(useEditor.getState()));
    } catch (err) {
      report(err);
      setOpening(null);
    }
  };
  const add = async (files: File[]) => {
    setBusy(true);
    await startWith(files);
    if (alive.current) setBusy(false);
  };

  return (
    <main className="home" data-testid="home">
      <section className="new">
        <FileButton id="file-input" className="primary big new-video" onFiles={(f) => void add(f)}>
          <Icon name="plus" size={26} />{busy ? "Opening…" : "New video"}
        </FileButton>
        <p className="hint">Choose one long video to cut it into shorts, or several to join them.</p>
        <LinkImport onMedia={startWithMedia} />
        <SpeechChoice toggle />
      </section>
      <section className="projects">
        <h2>Projects</h2>
        {projects && !projects.length && <p className="hint">Nothing here yet.</p>}
        <ul>
          {projects?.map((p) => (
            <li key={p.id} data-testid="project" data-id={p.id}>
              <button type="button" className="project" onClick={() => void open(p.id)} disabled={!!opening}>
                <div className="cover">{p.cover && <Thumb m={{ id: p.cover }} t={0} />}</div>
                <span><b>{p.name}</b><small>
                  {opening === p.id ? "Opening…" : `${p.outputs > 1 ? `${p.outputs} videos, ` : ""}${clock(p.duration)}, ${ago(p.updated_at)}`}
                </small></span>
              </button>
              <Sure className="icon" question="Delete?" id="delete-project" onYes={() => void deleteProject(p.id).then(refresh).catch(report)}>
                <Icon name="trash" size={18} />
              </Sure>
            </li>
          ))}
        </ul>
        {storage && (
          <p className="hint storage" data-testid="storage">{size(storage.total_bytes)} used on this computer.
            <button type="button" className="text" onClick={() => void sweepStorage().then(refresh).catch(report)} data-testid="clean-orphans">Clean up</button>
          </p>
        )}
      </section>
    </main>
  );
}

function ago(at: number): string {
  const s = Date.now() / 1000 - at;
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return s < 5e6 ? `${Math.round(s / 86400)} days ago` : new Date(at * 1000).toLocaleDateString();
}
