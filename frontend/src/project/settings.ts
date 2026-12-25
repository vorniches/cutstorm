import { create } from "zustand";
import { call } from "./api";
import { report } from "./store";
import type { Settings } from "./types";

export const useSettings = create<Settings>(() => ({
  export: { format: "mp4", gif_quality: "medium" }, look: null, pauses: { threshold_sec: 0.4, padding_sec: 0.08 },
}));

export const loadSettings = () => call<Settings>("/api/settings").then((s) => useSettings.setState(s)).catch(report);

export function keepSettings(patch: Partial<Settings>): void {
  useSettings.setState(patch);
  void call("/api/settings", "PUT", patch).catch(report);
}
