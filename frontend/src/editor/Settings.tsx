/** Choices for every project, open from the start page and from inside a project. */
import { useEffect } from "react";
import { create } from "zustand";
import { keepSettings, loadSettings, setWatermark, useSettings } from "../project/settings";
import { Choice, Icon, Slider, Toggle } from "./ui";

const useOpen = create(() => ({ open: false }));
const close = () => useOpen.setState({ open: false });

export function SettingsButton({ label = false }: { label?: boolean }) {
  return (
    <button type="button" className={label ? "" : "icon"} onClick={() => useOpen.setState({ open: true })} aria-label="Settings" title="Settings" data-testid="settings-button">
      <Icon name="settings" size={label ? 18 : 20} />{label && "Settings"}
    </button>
  );
}

export function SettingsDialog() {
  return useOpen((s) => s.open) ? <Dialog /> : null;
}

function Dialog() {
  const { watermark, export: file, pauses, look } = useSettings();
  useEffect(() => {
    // Another device may have changed them.
    void loadSettings();
    const key = (e: KeyboardEvent) => {
      // The keys of the editor behind it rest.
      e.stopPropagation();
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return (
    <div className="shade" onClick={close}>
      <div className="dialog settings" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()} data-testid="settings">
        <header><h2>Settings</h2><button type="button" className="icon" onClick={close} aria-label="Close" data-testid="close-settings"><Icon name="close" /></button></header>
        <Toggle label="Cut/Storm watermark" hint="On all videos you export. Agents cannot change it." id="watermark-toggle" value={watermark} onChange={(on) => void setWatermark(on)} />
        <h3>Export as</h3>
        <Choice id="settings-format" value={file.format} onChange={(format) => keepSettings({ export: { ...file, format } })} options={[["mp4", "Video"], ["gif", "GIF"]]} />
        {file.format === "gif" && <Choice id="settings-gif-quality" value={file.gif_quality} onChange={(gif_quality) => keepSettings({ export: { ...file, gif_quality } })} options={[["low", "Small"], ["medium", "Medium"], ["high", "Large"]]} />}
        <h3>Removing pauses</h3>
        <Slider label="Cut pauses longer than" id="settings-threshold" value={pauses.threshold_sec} min={0.1} max={2} step={0.05} show={`${pauses.threshold_sec.toFixed(2)} s`} onChange={(threshold_sec) => keepSettings({ pauses: { ...pauses, threshold_sec } })} />
        <Slider label="Leave around words" id="settings-padding" value={pauses.padding_sec} min={0} max={0.5} step={0.01} show={`${pauses.padding_sec.toFixed(2)} s`} onChange={(padding_sec) => keepSettings({ pauses: { ...pauses, padding_sec } })} />
        <h3>New projects</h3>
        {look
          ? <button type="button" className="wide" onClick={() => keepSettings({ look: null })} data-testid="forget-look">Go back to the standard format and captions</button>
          : <p className="hint">They start with the standard format and captions. To start with your own, open a video and press "Start new projects like this" in Frame or Captions.</p>}
      </div>
    </div>
  );
}
