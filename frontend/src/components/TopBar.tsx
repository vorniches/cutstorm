import { useState } from "react";
import { cancelExport, exportVideo, downloadUrl, ExportCancelledError, type ExportFormat, type GifQuality } from "../api";
import logoUrl from "../assets/lockup.png";
import { newJobId, openProgressWs } from "../progress";
import { useStore } from "../store";
import { HotkeysHelp } from "./HotkeysHelp";
import { UndoRedo } from "./UndoRedo";

function fmtTime(t: number): string {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

type TopBarProps = {
  onOpenSidebar: () => void;
};

export function TopBar({ onOpenSidebar }: TopBarProps) {
  const videoId = useStore((s) => s.videoId);
  const duration = useStore((s) => s.duration);
  const videoW = useStore((s) => s.videoW);
  const videoH = useStore((s) => s.videoH);
  const segments = useStore((s) => s.segments);
  const subtitleTrack = useStore((s) => s.subtitleTrack);
  const style = useStore((s) => s.style);
  const position = useStore((s) => s.position);
  const size = useStore((s) => s.size);
  const trim = useStore((s) => s.trim);
  const trimRange = useStore((s) => s.trimRange);
  const audio = useStore((s) => s.audio);
  const canvas = useStore((s) => s.canvas);
  const useSubs = useStore((s) => s.useSubs);
  const watermark = useStore((s) => s.watermark);
  const busy = useStore((s) => s.busy);
  const setBusy = useStore((s) => s.setBusy);
  const setError = useStore((s) => s.setError);
  const setProgress = useStore((s) => s.setProgress);
  const newProject = useStore((s) => s.newProject);
  const [format, setFormat] = useState<ExportFormat>("mp4");
  const [gifQuality, setGifQuality] = useState<GifQuality>("medium");
  const [cancelling, setCancelling] = useState(false);

  async function onExport() {
    if (!videoId) return;
    setBusy("exporting");
    setError(null);
    setProgress("encode", 0);

    const jobId = newJobId();
    let ws: WebSocket | null = null;

    try {
      ws = await openProgressWs(jobId);
      await exportVideo({
        videoId,
        segments: useSubs ? segments : [],
        style,
        position,
        size,
        canvas,
        jobId,
        trimSilences: trim.enabled,
        silenceThresholdSec: trim.threshold_sec,
        silencePaddingSec: trim.padding_sec,
        trim: trimRange,
        audio,
        format,
        gifQuality,
        watermark,
        subtitleTrack,
      });
      const url = downloadUrl(videoId, format);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${videoId}.${format}`;
      a.setAttribute("data-testid", "download-link");
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 500);
      setProgress("done", 100);
    } catch (err) {
      if (!(err instanceof ExportCancelledError)) setError(err instanceof Error ? err.message : String(err));
      setProgress("idle", 0);
    } finally {
      setBusy("idle");
      setCancelling(false);
      ws?.close();
    }
  }

  async function onCancelExport() {
    if (!videoId || cancelling) return;
    setCancelling(true);
    try {
      await cancelExport(videoId);
    } catch (err) {
      setCancelling(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <header className="topbar">
      <div className="brand">
        <button
          className="icon burger"
          onClick={onOpenSidebar}
          aria-label="Open saved projects"
          data-testid="open-sidebar"
          title="Saved projects"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <line x1="9" y1="3" x2="9" y2="21" />
          </svg>
        </button>
        <img src={logoUrl} alt="Cut/Storm" className="brand-logo" />
      </div>
      <div className="topbar-right">
        {videoId && (
          <>
            <span className="topbar-meta">
              {videoW}×{videoH} · {fmtTime(duration)} · {segments.length} segments
            </span>
            <UndoRedo />
            <HotkeysHelp />
            <button
              className="secondary"
              onClick={() => void newProject()}
              disabled={busy !== "idle"}
              data-testid="new-project"
            >
              New Project
            </button>
            <div className="export-group">
              <select
                className="export-format"
                data-testid="export-format"
                value={format}
                onChange={(e) => setFormat(e.target.value as ExportFormat)}
                disabled={busy !== "idle"}
                aria-label="Export format"
              >
                <option value="mp4">MP4</option>
                <option value="gif">GIF</option>
              </select>
              {format === "gif" && (
                <select
                  className="export-gif-quality"
                  data-testid="export-gif-quality"
                  value={gifQuality}
                  onChange={(e) => setGifQuality(e.target.value as GifQuality)}
                  disabled={busy !== "idle"}
                  aria-label="GIF quality"
                >
                  <option value="low">Low · 320px · 10fps</option>
                  <option value="medium">Medium · 480px · 15fps</option>
                  <option value="high">High · 720px · 20fps</option>
                </select>
              )}
              {busy === "exporting" ? (
                <button
                  className="primary export-cancel"
                  onClick={() => void onCancelExport()}
                  disabled={cancelling}
                  data-testid="export-button"
                  title="Cancel the export"
                >
                  <span className="export-cancel-busy">{cancelling ? "Cancelling…" : "Exporting…"}</span>
                  <span className="export-cancel-action">{cancelling ? "Cancelling…" : "Cancel"}</span>
                </button>
              ) : (
                <button
                  className="primary"
                  onClick={onExport}
                  disabled={busy !== "idle"}
                  data-testid="export-button"
                >
                  Export
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </header>
  );
}
