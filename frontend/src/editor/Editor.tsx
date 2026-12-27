import { useEffect, useState } from "react";
import logoUrl from "../assets/lockup.png";
import { usePlayer } from "../project/player";
import { currentOutput, edit, editOutput, hasLive, redo, set, undo, useEditor, type Panel, type View } from "../project/store";
import { followExports } from "../project/exports";
import { followRedraws } from "../project/live";
import { editHere } from "../project/save";
import { report } from "../project/store";
import { go, goHome } from "./actions";
import { Exports } from "./Exports";
import { Help, useKeys } from "./Keys";
import { CaptionsPanel, closePanel, FramePanel, PausesPanel, SoundPanel } from "./Panels";
import { InsertsPanel } from "./Inserts";
import { FitPanel } from "./Fit";
import { SettingsPanel } from "./Live";
import { SettingsButton } from "./Settings";
import { Stage, usePlaced } from "./Stage";
import { Transport } from "./Transport";
import { CutStrip, EditStrip, EditTools, MarkButton, OutputList, SourceTabs, Tiles, Uploads, useMarking } from "./Views";
import { TakesPanel } from "./Takes";
import { EditWords, PickWords } from "./Words";
import { Choice, Icon, useWide } from "./ui";

const TITLES: Record<NonNullable<Panel>, string> = { words: "Words", captions: "Captions", frame: "Frame", sound: "Sound", takes: "Takes", inserts: "Inserts", settings: "Page", pauses: "Pauses", fit: "Fit to the frame" };
const VIEWS = [["cut", "Cut"], ["join", "Join"], ["edit", "Edit"]] as const;
const VIEW_ICONS = { cut: "cut", join: "join", edit: "strip" };

const touch = matchMedia("(pointer: coarse)").matches;

function useHistory(): [boolean, boolean] {
  const read = (): [boolean, boolean] => {
    const h = useEditor.temporal.getState();
    return [h.pastStates.length > 0, h.futureStates.length > 0];
  };
  const [can, setCan] = useState(read);
  useEffect(() => useEditor.temporal.subscribe(() => setCan(read())), []);
  return can;
}

function PanelBody({ panel }: { panel: NonNullable<Panel> }) {
  const view = useEditor((s) => s.view);
  const placed = usePlaced();
  if (panel === "words") return view === "cut" ? <PickWords /> : <EditWords />;
  if (panel === "captions") return <CaptionsPanel />;
  if (panel === "frame") return <FramePanel />;
  if (panel === "sound") return <SoundPanel />;
  if (panel === "takes") return <TakesPanel />;
  if (panel === "inserts") return <InsertsPanel placed={placed} />;
  if (panel === "settings") return <SettingsPanel />;
  if (panel === "fit") return <FitPanel />;
  return <PausesPanel />;
}

function EditedElsewhere() {
  const editedOn = useEditor((s) => s.editedOn);
  const [busy, setBusy] = useState(false);
  if (!editedOn) return null;
  return (
    <div className="banner" role="status" data-testid="edited-on">
      <span>Being edited on {editedOn === "computer" ? "the computer" : `your ${editedOn}`}</span>
      <button type="button" disabled={busy} data-testid="edit-here" onClick={async () => {
        setBusy(true);
        await editHere().catch(report);
        setBusy(false);
      }}>Edit here</button>
    </div>
  );
}

export function Editor({ onPhones }: { onPhones: (() => void) | null }) {
  const wide = useWide();
  // Under a finger the strip moves and the playhead stays.
  const centred = !wide || touch;
  const { view, saving, panel, editedOn } = useEditor();
  const name = useEditor((s) => s.project!.name);
  const output = useEditor(currentOutput);
  const [canUndo, canRedo] = useHistory();
  const marking = useMarking();
  const [folded, setFolded] = useState(false);
  useKeys(marking);
  const id = useEditor((s) => s.project!.id);
  useEffect(() => followExports(id), [id]);
  useEffect(() => followRedraws(id), [id]);
  const live = useEditor(hasLive);
  const full = usePlayer((s) => s.full);

  // The panels of a wide window are tabs: one is always open.
  const tabs: NonNullable<Panel>[] = view === "cut" ? ["words"] : ["words", "captions", "frame", "sound", "inserts", "takes", ...(live ? ["settings" as const] : [])];
  useEffect(() => {
    if (wide && (view === "edit" || view === "join") && !panel) set({ panel: "words" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wide, view]);
  const tab = panel && (tabs.includes(panel) || panel === "pauses" || panel === "fit") ? panel : "words";
  const shown = wide ? (view === "export" ? null : tab) : panel;
  const openOutput = (id: string) => go("edit", { outputId: id });

  const pages = <Choice id="view" value={view === "export" ? null : view as "cut"} options={VIEWS} icons={wide ? VIEW_ICONS : undefined} onChange={(v) => go(v as View)} />;

  return (
    <div className={`editor ${wide ? "wide" : "narrow"} view-${view}${editedOn ? " readonly" : ""}`} data-testid="editor" data-view={view}>
      <header className="topbar">
        <button type="button" className="icon" onClick={() => void goHome()} aria-label="All projects" data-testid="go-home">
          {wide ? <img src={logoUrl} alt="Cut/Storm" height={26} /> : <Icon name="back" />}
        </button>
        {wide && <input className="project-name" value={name} onChange={(e) => edit((p) => ({ ...p, name: e.target.value }))} aria-label="Project name" data-testid="project-name" />}
        {!wide && pages}
        <button type="button" className="icon" onClick={undo} disabled={!canUndo || !!editedOn} aria-label="Undo" data-testid="undo"><Icon name="undo" /></button>
        <button type="button" className="icon" onClick={redo} disabled={!canRedo || !!editedOn} aria-label="Redo" data-testid="redo"><Icon name="redo" /></button>
        {wide && <>
          <span className={`saving ${saving}`} data-testid="saving" data-state={saving}>{saving === "offline" ? "Not saved, trying again" : saving === "saving" ? "Saving" : "Saved"}</span>
          <Help />
          <SettingsButton />
          {onPhones && <button type="button" onClick={onPhones} data-testid="phone-button"><Icon name="phone" size={18} />Phone</button>}
        </>}
        <button type="button" className="primary" onClick={() => go("export")} data-testid="go-export">Export</button>
      </header>
      <EditedElsewhere />
      {!wide && saving === "offline" && <div className="banner warn" data-testid="saving" data-state={saving}>No connection to the computer. Your changes are kept here.</div>}

      {view === "export" ? <Exports /> : <>
        {wide && (
          <aside className="left">
            <Uploads />
            {view === "cut" && <SourceTabs />}
            <h2>Videos</h2>
            <OutputList onOpen={openOutput} />
          </aside>
        )}
        <section className={`centre${full ? " full" : ""}`}>
          {!wide && <Uploads />}
          <Stage />
          <Transport />
        </section>

        <section className="below">
          {view === "cut" && <>
            <CutStrip open={marking.open} centred={centred} />
            {!wide && <div className="scroll"><SourceTabs /><OutputList onOpen={openOutput} /></div>}
            <div className="cut-actions">
              {!wide && <button type="button" className="big" onClick={() => set({ panel: "words" })} data-testid="open-words"><Icon name="words" />Words</button>}
              <MarkButton marking={marking} />
            </div>
          </>}
          {view === "join" && <div className="scroll"><Tiles /></div>}
          {view === "edit" && <>
            {wide && <div className="tool-row"><EditTools panels={false} />
              <button type="button" className={`icon fold${folded ? " folded" : ""}`} onClick={() => setFolded(!folded)} aria-label={folded ? "Show the sound" : "Hide the sound"} data-testid="fold-sound"><Icon name="fold" /></button>
            </div>}
            <EditStrip centred={centred} showSound={wide && !folded} />
            {!wide && <EditTools panels />}
          </>}
        </section>

        {shown && (output || view === "cut") && (
          <aside className={wide ? "right" : "sheet"} data-testid="panel" data-panel={shown}>
            {wide ? (
              <div className="tabs" role="tablist">{tabs.map((t) => (
                <button key={t} type="button" role="tab" aria-selected={t === shown} className={t === shown ? "active" : ""} onClick={() => set({ panel: t })} data-testid={`tab-${t}`}>{TITLES[t]}</button>
              ))}</div>
            ) : (
              <header><h2>{TITLES[shown]}</h2><button type="button" className="icon" onClick={closePanel} aria-label="Done" data-testid="close-panel"><Icon name="check" /></button></header>
            )}
            {(shown === "pauses" || shown === "fit") && wide && <h2>{TITLES[shown]}</h2>}
            <fieldset className="panel-body" disabled={!!editedOn}>
              {wide && shown !== "words" && output && <OutputName id={output.id} name={output.name} />}
              <PanelBody panel={shown} />
            </fieldset>
          </aside>
        )}
      </>}
      {wide && <nav className="pages">{pages}</nav>}
    </div>
  );
}

function OutputName({ id, name }: { id: string; name: string }) {
  return <label className="output-name">Name<input value={name} maxLength={200} data-testid="output-name" onChange={(e) => editOutput((o) => ({ ...o, name: e.target.value }), id)} /></label>;
}
