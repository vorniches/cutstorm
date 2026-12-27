import { create } from "zustand";
import { call } from "./api";
import { report } from "./store";
import type { Settings } from "./types";

export const useSettings = create<Settings>(() => ({
  export: { format: "mp4", gif_quality: "medium" }, look: null, pauses: { threshold_sec: 0.4, padding_sec: 0.08 }, watermark: true,
}));

export const loadSettings = () => call<Settings>("/api/settings").then((s) => useSettings.setState(s)).catch(report);

export function keepSettings(patch: Partial<Omit<Settings, "watermark">>): void {
  useSettings.setState(patch);
  void call("/api/settings", "PUT", patch).catch(report);
}

/** Has a request of its own: the server takes it from the editor only. */
export async function setWatermark(on: boolean): Promise<void> {
  useSettings.setState({ watermark: on });
  try {
    await call("/api/settings/watermark", "PUT", { on });
    window.dispatchEvent(new Event("cutstorm:watermark"));
  } catch (err) {
    report(err);
    void loadSettings();
  }
}
