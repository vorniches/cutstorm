import { useEffect, useState, type ReactNode } from "react";

const PATHS: Record<string, string> = {
  cut: "M8.5 7.5L20 19M8.5 16.5L20 5M9 6a3 3 0 1 1-6 0a3 3 0 1 1 6 0M9 18a3 3 0 1 1-6 0a3 3 0 1 1 6 0",
  join: "M3 6h7v12H3zM14 6h7v12h-7z", strip: "M3 5h11v4H3zM7 10h14v4H7zM3 15h8v4H3z",
  back: "M15 5l-7 7 7 7", undo: "M4 9h10a6 6 0 0 1 0 12h-3M4 9l5-5M4 9l5 5", redo: "M20 9H10a6 6 0 0 0 0 12h3M20 9l-5-5M20 9l-5 5",
  play: "M7 4l13 8-13 8z", pause: "M7 4v16M17 4v16", split: "M12 3v18M8 8l-4 4 4 4M16 8l4 4-4 4",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13", copy: "M9 9h11v11H9zM15 9V4H4v11h5", plus: "M12 5v14M5 12h14",
  frame: "M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4", text: "M5 6V4h14v2M12 4v16M9 20h6",
  words: "M4 6h16M4 11h16M4 16h10", sound: "M4 10v4h4l5 4V6L8 10zM17 9a4 4 0 0 1 0 6", pauses: "M4 12h3M17 12h3M10 6v12M14 6v12",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M17 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0M11 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0",
  inserts: "M3 5h18v14H3zM8 9h8v6H8z",
  takes: "M3 8h13v11H3zM7 8V4h14v11h-5",
  phone: "M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM11 18h2", close: "M6 6l12 12M18 6L6 18",
  left: "M14 6l-6 6 6 6", right: "M10 6l6 6-6 6", start: "M6 4v16M20 12H10M14 8l-4 4 4 4", end: "M18 4v16M4 12h10M10 8l4 4-4 4",
  export: "M12 16V4M7 9l5-5 5 5M5 14v6h14v-6",
  down: "M12 4v12M7 11l5 5 5-5M5 20h14", link: "M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1",
  edit: "M4 20l1-5L16 4l4 4L9 19zM14 6l4 4",
  stop: "M6 6h12v12H6z", "cut-back": "M6 5v14M19 5l-9 7 9 7z", "cut-on": "M18 5v14M5 5l9 7-9 7z",
  repeat: "M17 3l4 4-4 4M3 12V9a2 2 0 0 1 2-2h16M7 21l-4-4 4-4M21 12v3a2 2 0 0 1-2 2H3", speed: "M4 18a9 9 0 1 1 16 0M12 14l4-5",
  only: "M4 14v-2a8 8 0 0 1 16 0v2M4 14h3v6H4zM17 14h3v6h-3z",
  muted: "M4 10v4h4l5 4V6L8 10zM17 10l4 4M21 10l-4 4", full: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5", small: "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5",
  help: "M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2M12 18v.01", fold: "M6 9l6 6 6-6", check: "M5 12l5 5 9-11", minus: "M5 12h14",
};

export function Icon({ name, size = 20 }: { name: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={["play", "stop", "cut-back", "cut-on"].includes(name) ? "currentColor" : "none"} stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Tool({ icon, label, onClick, active, disabled, id }: {
  icon: string; label: string; onClick: () => void; active?: boolean; disabled?: boolean; id?: string;
}) {
  return (
    <button type="button" className={`tool${active ? " active" : ""}`} onClick={onClick} disabled={disabled}
      aria-pressed={active} data-testid={id ?? `tool-${icon}`}>
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
}

export function Choice<T extends string>({ value, options, onChange, id, icons }: {
  value: T | null; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; id: string; icons?: Record<T, string>;
}) {
  return (
    <div className="choice" role="radiogroup" data-testid={id}>
      {options.map(([v, label]) => (
        <button key={v} type="button" role="radio" aria-checked={v === value} className={v === value ? "active" : ""}
          onClick={() => onChange(v)} data-testid={`${id}-${v}`}>
          {icons && <Icon name={icons[v]} size={16} />}{label}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ label, value, onChange, id, hint, disabled }: {
  label: string; value: boolean; onChange: (v: boolean) => void; id: string; hint?: string; disabled?: boolean;
}) {
  return (
    <label className={`toggle${disabled ? " off" : ""}`}>
      <span>{label}{hint && <small>{hint}</small>}</span>
      <input type="checkbox" role="switch" checked={value} disabled={disabled} onChange={(e) => onChange(e.target.checked)} data-testid={id} />
    </label>
  );
}

export function Slider({ label, value, min, max, step, onChange, show, id }: {
  label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; show?: string; id: string;
}) {
  return (
    <label className="slider">
      <span>{label}<output>{show ?? value}</output></span>
      <input type="range" min={min} max={max} step={step} value={value} data-testid={id}
        onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

export function Colour({ label, value, onChange, id }: { label: string; value: string; onChange: (v: string) => void; id: string }) {
  return (
    <label className="colour">
      <input type="color" value={value} data-testid={id} onChange={(e) => onChange(e.target.value.toUpperCase())} />
      <span>{label}</span>
    </label>
  );
}

export function More({ children, title = "More" }: { children: ReactNode; title?: string }) {
  return (
    <details className="more">
      <summary data-testid="more">{title}</summary>
      <div className="stack">{children}</div>
    </details>
  );
}

/** Asks in place of the button that was pressed. */
export function Sure({ onYes, children, question, className, id }: {
  onYes: () => void; children: ReactNode; question: string; className?: string; id?: string;
}) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(false), 4000);
    return () => clearTimeout(t);
  }, [asking]);
  return (
    <button type="button" className={`${className ?? ""}${asking ? " danger" : ""}`} data-testid={id}
      aria-label={asking ? question : undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (asking) onYes();
        setAsking(!asking);
      }}>
      {asking ? question : children}
    </button>
  );
}

export function useWide(): boolean {
  const [query] = useState(() => matchMedia("(min-width: 900px)"));
  const [wide, setWide] = useState(query.matches);
  useEffect(() => {
    const change = () => setWide(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, [query]);
  return wide;
}

export function clock(t: number, tenths = false): string {
  const s = Math.max(0, t);
  const m = Math.floor(s / 60);
  const rest = tenths ? (Math.floor((s % 60) * 10) / 10).toFixed(1).padStart(4, "0") : String(Math.floor(s % 60)).padStart(2, "0");
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${rest}` : `${m}:${rest}`;
}

/** Short lengths with tenths. */
export const length = (t: number) => clock(t, t < 10);

export const size = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);

export const ACCEPT = "video/*,audio/*,image/gif,.mkv";
const KNOWN = /\.(mp4|mov|mkv|webm|avi|gif|mp3|wav|m4a|ogg|flac|aac)$/i;
export const isMediaFile = (f: File) => /^(video|audio)\//.test(f.type) || f.type === "image/gif" || KNOWN.test(f.name);

export function FileButton({ onFiles, children, className, accept = ACCEPT, multiple = true, id }: {
  onFiles: (files: File[]) => void; children: ReactNode; className?: string; accept?: string; multiple?: boolean; id: string;
}) {
  return (
    <label className={`filebutton ${className ?? ""}`}>
      {children}
      <input type="file" accept={accept} multiple={multiple} data-testid={id}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }} />
    </label>
  );
}
