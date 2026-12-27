import { useEffect, useState } from "react";
import logoUrl from "./assets/lockup.png";
import { ApiError, call } from "./project/api";
import { setOnPhone } from "./project/media";
import { loadSettings } from "./project/settings";
import { closeProject, openProject, setDeviceName } from "./project/save";
import { notify, report, set, useEditor, type View } from "./project/store";
import { startWith } from "./editor/actions";
import { Editor } from "./editor/Editor";
import { Home } from "./editor/Home";
import { claim, PairPage, PhonePanel } from "./editor/Phones";
import { addMore } from "./editor/actions";
import { SettingsButton, SettingsDialog } from "./editor/Settings";
import { RenderPage } from "./editor/RenderPage";
import { Icon, isMediaFile } from "./editor/ui";
import { loadFonts } from "./fonts";

const VIEWS = ["cut", "join", "edit", "export"];

/** Show what the address says. */
async function follow(): Promise<void> {
  const q = new URLSearchParams(location.search);
  const id = q.get("project");
  const view = VIEWS.includes(q.get("view") ?? "") ? (q.get("view") as View) : undefined;
  const { project } = useEditor.getState();
  if (!id) {
    if (project) await closeProject();
    set({ project: null, view: "home", panel: null });
  } else if (project?.id === id) {
    set({ view: view ?? "edit", panel: null, clipId: null, outputId: q.get("output") ?? useEditor.getState().outputId });
  } else {
    await openProject(id, view, q.get("output")).catch((err) => {
      history.replaceState(null, "", "/");
      report(err instanceof ApiError && err.status === 404 ? new Error("This project is no longer here.") : err);
    });
  }
}

type Way = "looking" | "in" | "unpaired" | "offline";

export function App() {
  return new URLSearchParams(location.search).get("render") === "1" ? <RenderPage /> : <Main />;
}

function Main() {
  const [way, setWay] = useState<Way>("looking");
  const [local, setLocal] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [phones, setPhones] = useState(false);
  const view = useEditor((s) => s.view);
  const open = useEditor((s) => !!s.project);
  const notice = useEditor((s) => s.notice);

  const enter = async () => {
    try {
      const me = await call<{ phone: string | null; local: boolean }>("/api/phones/me");
      setOnPhone(!me.local);
      setLocal(me.local);
      setDeviceName(me.phone ?? "computer");
      void loadFonts();
      await loadSettings();
      await follow();
      setWay("in");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setWay("unpaired");
      else {
        setWay("offline");
        setTimeout(() => void enter(), 3000);
      }
    }
  };

  useEffect(() => {
    void (async () => {
      const code = location.hash.slice(1);
      if (/^[A-Z0-9]{6}$/i.test(code)) {
        history.replaceState(null, "", location.pathname + location.search);
        // A phone that is in already needs no second key.
        const paired = await call("/api/phones/me").then(() => true, () => false);
        if (!paired) await claim(code).catch((err) => setProblem(err.message));
      }
      await enter();
    })();
    const back = () => void follow();
    const out = () => setWay("unpaired");
    window.addEventListener("popstate", back);
    window.addEventListener("cutstorm:unpaired", out);
    return () => {
      window.removeEventListener("popstate", back);
      window.removeEventListener("cutstorm:unpaired", out);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => notify(null), 7000);
    return () => clearTimeout(t);
  }, [notice]);

  // Files can be dropped anywhere.
  useEffect(() => {
    const over = (e: DragEvent) => e.dataTransfer?.types.includes("Files") && e.preventDefault();
    const drop = (e: DragEvent) => {
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      const good = files.filter(isMediaFile);
      if (!good.length) return notify("Drop video or audio files here.");
      void (useEditor.getState().project ? addMore(good) : startWith(good));
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);

  if (way === "unpaired") return <PairPage problem={problem} onPaired={() => void enter()} />;
  if (way !== "in") return <div className="pair">{way === "offline" ? <p data-testid="offline">The computer cannot be reached. Check that Cut/Storm is running, and that the phone is on the same Wi-Fi.</p> : null}</div>;
  return (
    <>
      {open && view !== "home" ? <Editor onPhones={local ? () => setPhones(true) : null} /> : (
        <div className="shell">
          <header className="topbar">
            <img src={logoUrl} alt="Cut/Storm" height={26} />
            <div className="row">
              <SettingsButton label />
              {local && <button type="button" onClick={() => setPhones(true)} data-testid="phone-button"><Icon name="phone" size={18} />Phone</button>}
            </div>
          </header>
          <Home />
        </div>
      )}
      <SettingsDialog />
      {phones && <PhonePanel onClose={() => setPhones(false)} />}
      {notice && <div className="toast" role="alert" onClick={() => notify(null)} data-testid="toast">{notice}</div>}
    </>
  );
}
