/** The buttons under the video. How it is listened to here changes nothing in the export. */
import { useEffect, useRef, useState } from "react";
import { player, SPEEDS, usePlayer } from "../project/player";
import { useEditor } from "../project/store";
import { usePlaced } from "./Stage";
import { clock, Icon } from "./ui";

export function Transport() {
  const { time, playing, duration, speed, loop, full } = usePlayer();
  const round = loop?.what === "video";
  const part = loop && !round;
  const [open, setOpen] = useState(false);
  useFullScreen(full);
  const row = useRef<HTMLDivElement>(null);
  // Safari gives a pressed button no focus, so losing it says nothing.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !row.current!.contains(e.target as Node) && setOpen(false);
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [open]);
  const button = (icon: string, label: string, id: string, onClick: () => void, more = "") => (
    <button type="button" className={`icon ${more}`} onClick={onClick} aria-label={label} title={label} data-testid={id}><Icon name={icon} /></button>
  );
  const step = (d: number) => {
    player.pause();
    player.seek(time + d);
  };
  return (
    <div className="transport" ref={row}>
      <span className="time" data-testid="time">{clock(time, true)} / {clock(duration, true)}</span>
      <div>
        {button("stop", "Stop: back to where it was started, then to the beginning", "stop", () => player.stop())}
        {button("cut-back", "To the cut before", "cut-before", () => player.toCut(-1))}
        {button("left", "One frame back", "frame-back", () => step(-1 / 30), "roomy")}
        <button type="button" className="icon play" onClick={() => player.toggle()} aria-label={playing ? "Pause" : "Play"} data-testid="play" data-playing={playing}>
          <Icon name={playing ? "pause" : "play"} size={24} />
        </button>
        {button("right", "One frame forward", "frame-on", () => step(1 / 30), "roomy")}
        {button("cut-on", "To the next cut", "cut-after", () => player.toCut(1))}
      </div>
      <div>
        <button type="button" className={`icon${round ? " on" : ""}`} onClick={() => player.repeat(round ? null : "video")} aria-label="Repeat the video" title="Repeat the video: the end goes on into the beginning"
          aria-pressed={round} data-testid="repeat-video"><Icon name="repeat" /></button>
        <button type="button" className={`icon${open || part || speed !== 1 ? " on" : ""}`} onClick={() => setOpen(!open)} aria-label="Speed, repeat and volume" title="Speed, repeat and volume" aria-expanded={open} data-testid="listening">
          {speed !== 1 ? <b>{speed}×</b> : <Icon name={part ? "repeat" : "speed"} />}
        </button>
        <Volume />
        {button(full ? "small" : "full", full ? "Leave full screen" : "Full screen", "full-screen", () => {
          setOpen(false);
          usePlayer.setState({ full: !full });
        })}
      </div>
      {open && <Listening step={step} />}
    </div>
  );
}

function Volume() {
  const { volume, muted } = usePlayer();
  const quiet = muted || !volume;
  return (
    <div className="listening-volume roomy">
      <button type="button" className={`icon${quiet ? " on" : ""}`} onClick={() => player.listen({ muted: !muted })} aria-label={muted ? "Sound on" : "Sound off, only here"} title={muted ? "Sound on" : "Sound off, only here"}
        aria-pressed={muted} data-testid="mute"><Icon name={quiet ? "muted" : "sound"} /></button>
      <div>
        <Level />
        <VolumeSlider />
      </div>
    </div>
  );
}

function VolumeSlider() {
  const { volume, muted } = usePlayer();
  return <input type="range" min={0} max={1} step={0.02} value={muted ? 0 : volume} aria-label="Volume, only here" title="Volume, only here" data-testid="listening-volume"
    onChange={(e) => player.listen({ volume: Number(e.target.value), muted: false })} />;
}

const LOWEST = -48;

/** How loud the video is, whatever the volume here. It turns red where the sound does not fit any more. */
function Level() {
  const bar = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const playing = usePlayer((s) => s.playing);
  useEffect(() => {
    if (!playing) return;
    setOver(false);
    let shown = LOWEST;
    let last = performance.now();
    let raf = requestAnimationFrame(function draw(now) {
      raf = requestAnimationFrame(draw);
      const dB = player.peak();
      // It falls by 24 dB in a second.
      shown = Math.max(LOWEST, dB, shown - (24 * (now - last)) / 1000);
      last = now;
      bar.current!.style.transform = `scaleX(${Math.min(1, 1 - shown / LOWEST)})`;
      if (dB >= 0) setOver(true);
    });
    return () => {
      cancelAnimationFrame(raf);
      if (bar.current) bar.current.style.transform = "scaleX(0)";
    };
  }, [playing]);
  return <div className={`level${over ? " over" : ""}`} title={over ? "Too loud: the sound is cut off at the top" : "Level of the sound"} data-testid="level" data-over={over}><div ref={bar} /></div>;
}

/** What has no place of its own in the row. */
function Listening({ step }: { step: (by: number) => void }) {
  const { speed, loop } = usePlayer();
  const cutting = useEditor((s) => s.view === "cut");
  const clipId = useEditor((s) => s.clipId);
  const placed = usePlaced();
  const chosen = placed.some((p) => p.clip.id === clipId) ? clipId! : undefined;
  const repeat = (what: "clip" | "cut") => player.repeat(loop?.what === what ? null : what, chosen);
  return (
    <div className="listening" data-testid="listening-panel">
      <div className="choice" role="radiogroup" aria-label="Speed">
        {SPEEDS.map((v) => <button key={v} type="button" role="radio" aria-checked={v === speed} className={v === speed ? "active" : ""} onClick={() => player.setSpeed(v)} data-testid={`speed-${v}`}>{v}×</button>)}
      </div>
      {!cutting && <div className="row">
        <button type="button" className={loop?.what === "clip" ? "active" : ""} aria-pressed={loop?.what === "clip"} onClick={() => repeat("clip")} data-testid="repeat-clip"><Icon name="repeat" size={16} />Repeat the clip</button>
        <button type="button" className={loop?.what === "cut" ? "active" : ""} aria-pressed={loop?.what === "cut"} disabled={placed.length < 2} onClick={() => repeat("cut")} data-testid="repeat-cut"><Icon name="repeat" size={16} />Repeat the cut</button>
      </div>}
      <div className="cramped">
        <Volume />
        <div className="row">
          <button type="button" onClick={() => step(-1 / 30)}><Icon name="left" size={16} />Frame</button>
          <button type="button" onClick={() => step(1 / 30)}>Frame<Icon name="right" size={16} /></button>
        </div>
      </div>
    </div>
  );
}

/** An iPhone gives only its own player the whole screen. There the video fills the page. */
function useFullScreen(full: boolean): void {
  useEffect(() => {
    if (!full) return;
    const leave = () => usePlayer.setState({ full: false });
    const changed = () => !document.fullscreenElement && leave();
    const key = (e: KeyboardEvent) => e.key === "Escape" && leave();
    window.addEventListener("keydown", key);
    document.addEventListener("fullscreenchange", changed);
    void document.documentElement.requestFullscreen?.().catch(() => {});
    return () => {
      window.removeEventListener("keydown", key);
      document.removeEventListener("fullscreenchange", changed);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, [full]);
  // The editor is left while it is full: by the back button of a phone.
  useEffect(() => () => usePlayer.setState({ full: false }), []);
}
