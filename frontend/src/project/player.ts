/** Plays an output: one <video> shows a clip while the other waits at the start of the next. The sound of
 * everything comes from the mixer, whose clock they all follow. */
import { create } from "zustand";
import { mediaUrl, safari, useUploads } from "./media";
import { boxAt } from "./box";
import { EDGE, Mixer, type Lane } from "./mixer";
import { clipAt, continues, ducking, durationOf, faded, fitOf, pictureAt, sourceTime, targetSize, voices, type Heard, type Placed, type Shown, type Span } from "./timeline";
import type { CanvasConfig } from "../captions/types";
import type { Effect, Media, Source } from "./types";

export const usePlayer = create<{ time: number; playing: boolean; duration: number; peeking: boolean }>(() => ({ time: 0, playing: false, duration: 0, peeking: false }));

export type Plan = {
  placed: Placed[];
  media: Record<string, Media | null>;
  sources: Source[];
  canvas: CanvasConfig;
  /** Sound under the output. */
  heard: Heard[];
  sourceVolume: number;
  /** Short sounds and when they start. */
  effects: { effect: Effect; start: number }[];
  inserts: Shown[];
  /** When somebody speaks in a file. */
  spoken: Record<string, Span[]>;
};

/** A picture this far from the sound runs a little faster or slower until it is `EXACT`; one that is `LOST` jumps. */
// Safari stumbles whenever the speed changes, so there it takes more to do it.
const DRIFT = safari ? 0.08 : 0.025;
const EXACT = safari ? 0.03 : 0.008;
const LOST = 0.5;
/** Playing does not wait longer for the first sound than this, in milliseconds. */
const PATIENCE = 4000;
/** Nor for the audio of the browser. */
const WAKING = 500;

/** Not on the server yet: only this page has it. */
export const isUploading = (id: string): boolean => {
  const u = useUploads.getState()[id];
  return !!u && u.state !== "done";
};

/** Everything that is heard, as in `build_sound` of the server. */
export function lanesOf(plan: Plan): Lane[] {
  const { placed, sources, media } = plan;
  const total = durationOf(placed);
  const lanes: Lane[] = [];
  placed.forEach((p, i) => {
    const { clip, start, end } = p;
    const source = sources.find((s) => s.media_id === clip.media_id);
    const m = media[clip.media_id];
    const fadeIn = i > 0 && !continues(placed[i - 1].clip, clip) ? EDGE : 0;
    const fadeOut = i + 1 < placed.length && !continues(clip, placed[i + 1].clip) ? EDGE : 0;
    const lane = { start, end, fadeIn, fadeOut };
    if (m?.has_audio && !isUploading(clip.media_id)) {
      lanes.push({ ...lane, key: `clip ${i}`, file: clip.media_id, from: clip.in_sec, volume: plan.sourceVolume * (source?.volume ?? 1) * clip.volume });
    }
    for (const t of source?.linked_tracks ?? []) {
      lanes.push({ ...lane, key: `clip ${i} ${t.id}`, file: t.id, from: clip.in_sec + t.offset, volume: t.volume * clip.volume });
    }
  });
  for (const { insert, from, to } of plan.inserts) {
    if (media[insert.media_id]?.has_audio) {
      lanes.push({ key: `insert ${insert.id}`, file: insert.media_id, start: from, end: to, from: insert.in_sec, volume: insert.volume, fadeIn: EDGE, fadeOut: EDGE });
    }
  }
  for (const { effect, start } of plan.effects) {
    lanes.push({ key: `effect ${effect.id}`, file: effect.track_id, start, end: Math.min(total, start + (effect.duration ?? total)), from: 0, volume: effect.volume });
  }
  const voice = plan.heard.some((h) => h.track.duck) ? voices(placed, plan.heard, sources, plan.sourceVolume, (id) => plan.spoken[id] ?? []) : [];
  for (const { track: t, start, end } of plan.heard) {
    const [fadeIn, fadeOut] = faded(end - start, t.fade_in ?? 0, t.fade_out ?? 0);
    lanes.push({
      key: `track ${t.id}`, file: t.id, start, end, from: t.in_sec ?? 0, volume: t.volume, fadeIn, fadeOut,
      loop: t.loop && t.duration ? t.duration : undefined, corners: t.duck ? ducking(voice, t.duck) : undefined,
    });
  }
  return lanes;
}

class Deck {
  readonly el = document.createElement("video");
  /** Index of the clip this deck stands at. */
  at = -1;
  private url = "";
  private wanted: number | null = null;
  private gain: GainNode | null = null;

  constructor() {
    const { el } = this;
    el.playsInline = true;
    el.preload = "auto";
    el.disablePictureInPicture = true;
    el.setAttribute("data-testid", "player-video");
    el.addEventListener("seeked", () => this.catchUp());
    el.addEventListener("loadedmetadata", () => this.catchUp());
  }

  private catchUp(): void {
    const t = this.wanted;
    this.wanted = null;
    if (t !== null && Math.abs(this.el.currentTime - t) > 0.001) this.el.currentTime = t;
  }

  open(url: string, t: number): void {
    if (this.url !== url) {
      this.url = url;
      this.wanted = null;
      this.el.src = url;
    }
    // One seek at a time: a finger on the timeline asks for more than a phone can do.
    if (this.el.readyState === 0 || this.el.seeking) this.wanted = t;
    else if (Math.abs(this.el.currentTime - t) > 0.001) this.el.currentTime = t;
  }

  get ready(): boolean {
    return this.wanted === null && !this.el.seeking && this.el.readyState >= 2;
  }
  shows(url: string): boolean {
    return this.url === url;
  }
  /** Only a file that is not on the server yet sounds from here. */
  volume(v: number, ctx: AudioContext | null): void {
    this.gain = setVolume(this.el, v, ctx, this.gain);
  }
  /** Stay with the clock. False when that takes a jump. */
  follow(t: number, settling: boolean): boolean {
    const { el } = this;
    if (el.seeking || el.ended || el.readyState < 2 || t > el.duration - 0.06) return true;
    const late = t - el.currentTime;
    if (Math.abs(late) > LOST) return false;
    if (settling) return true;
    if (Math.abs(late) > DRIFT) {
      const rate = 1 + Math.sign(late) * (!el.muted ? 0.04 : Math.abs(late) > 0.15 ? 0.4 : 0.15);
      if (el.playbackRate !== rate) el.playbackRate = rate;
    } else if (Math.abs(late) < EXACT && el.playbackRate !== 1) el.playbackRate = 1;
    return true;
  }
  /** The file is over before the clip is. */
  over(t: number): boolean {
    return this.el.ended || t > this.el.duration - 0.06;
  }
  run(): void {
    if (this.el.paused && !this.el.ended) void this.el.play().catch(() => {});
  }
  rest(): void {
    this.el.pause();
    if (this.el.playbackRate !== 1) this.el.playbackRate = 1;
  }
}

/** iPhones ignore `volume`, and nothing plays louder than the file without WebAudio. */
function setVolume(el: HTMLMediaElement, v: number, ctx: AudioContext | null, gain: GainNode | null): GainNode | null {
  el.muted = v === 0;
  if (!gain && ctx && v !== 0 && v !== 1) {
    gain = ctx.createGain();
    ctx.createMediaElementSource(el).connect(gain).connect(ctx.destination);
  }
  if (gain) gain.gain.value = v;
  else el.volume = Math.min(1, v);
  return gain;
}

class Player {
  private decks = [new Deck(), new Deck()];
  private front = 0;
  private plan: Plan | null = null;
  private index = 0;
  /** The time of the source that is seen. */
  private now = 0;
  private raf = 0;
  private unlocked = false;
  private mixer = new Mixer();
  private stage: HTMLElement | null = null;
  /** Since when playing has waited for a picture or for sound. */
  private waiting = 0;
  private lastTick = 0;
  /** How long a picture takes to set off, in seconds: after a pause, where the sound waits for it, and on a cut,
   * where the next one stands that much further on. Both are measured whenever it happens. */
  private slow = { start: safari ? 0.1 : 0.04, cut: safari ? 0.07 : 0 };
  private setOff: { what: "start" | "cut"; at: number } | null = null;
  private fetching: ReturnType<typeof setTimeout> | undefined;

  attach(stage: HTMLElement): () => void {
    this.stage = stage;
    for (const d of this.decks) stage.appendChild(d.el);
    this.layout();
    return () => {
      if (this.stage === stage) this.pause();
    };
  }

  setPlan(plan: Plan | null): void {
    const before = this.plan;
    this.plan = plan;
    const same = this.mixer.set(plan ? lanesOf(plan) : []);
    const duration = plan ? durationOf(plan.placed) : 0;
    usePlayer.setState({ duration });
    // Only a volume or a look was changed: what plays goes on.
    if (same && plan && before && plan.placed === before.placed && plan.media === before.media && usePlayer.getState().playing) return this.layout();
    for (const d of this.decks) d.at = -1;
    if (!plan?.placed.length) {
      this.pause();
      usePlayer.setState({ time: 0 });
      for (const d of this.decks) d.el.style.visibility = "hidden";
      return;
    }
    this.seek(Math.min(usePlayer.getState().time, duration));
  }

  private media(i: number): Media | null {
    const p = this.plan?.placed[i];
    return (p && this.plan!.media[p.clip.media_id]) || null;
  }

  private stand(deck: Deck, i: number, t: number): void {
    const m = this.media(i);
    if (deck === this.decks[this.front]) this.now = t;
    deck.at = m ? i : -1;
    if (m) deck.open(mediaUrl(m), t);
  }

  seek(time: number): void {
    const { plan } = this;
    if (!plan?.placed.length) return;
    const t = Math.min(Math.max(time, 0), durationOf(plan.placed));
    this.index = clipAt(plan.placed, t);
    const m = this.media(this.index);
    const back = this.decks[1 - this.front];
    if (m && !this.decks[this.front].shows(mediaUrl(m)) && back.shows(mediaUrl(m))) this.swap();
    this.stand(this.decks[this.front], this.index, sourceTime(plan.placed[this.index], t));
    usePlayer.setState({ time: t, peeking: false });
    this.layout();
    this.prepare();
    this.wait();
    clearTimeout(this.fetching);
    // So that playing can begin at once.
    if (!usePlayer.getState().playing) this.fetching = setTimeout(() => this.mixer.prepare(usePlayer.getState().time), 150);
  }

  /** Stand still until picture and sound are ready. */
  private wait(): void {
    this.mixer.stop();
    this.setOff = null;
    this.waiting = performance.now();
    this.decks[this.front].rest();
  }

  /** Show a frame of a clip that may lie outside its edges, while they are dragged. */
  peek(clipIndex: number, source: number): void {
    this.pause();
    usePlayer.setState({ peeking: true });
    this.index = clipIndex;
    this.stand(this.decks[this.front], clipIndex, source);
    this.layout();
  }

  /** The next clip that needs a jump. */
  private nextJump(): number {
    const { placed } = this.plan!;
    let i = this.index + 1;
    while (i < placed.length && continues(placed[i - 1].clip, placed[i].clip)) i++;
    return i < placed.length ? i : -1;
  }

  private prepare(): void {
    const next = this.nextJump();
    const back = this.decks[1 - this.front];
    back.rest();
    if (next >= 0 && back.at !== next) {
      const { clip } = this.plan!.placed[next];
      const ahead = this.slow.cut > 0.02 ? this.slow.cut : 0;
      this.stand(back, next, Math.min(clip.in_sec + ahead, Math.max(clip.in_sec, clip.out_sec - 0.05)));
    } else if (next < 0) back.at = -1;
  }

  private swap(): void {
    this.front = 1 - this.front;
  }

  private layout(): void {
    const { plan } = this;
    const front = this.decks[this.front];
    this.decks[1 - this.front].el.style.visibility = "hidden";
    const p = plan?.placed[this.index];
    const m = this.media(this.index);
    if (!plan || !p || !m) {
      front.el.style.visibility = "hidden";
      return;
    }
    this.arrange(front, p, m);
    front.el.style.visibility = m.is_audio_only ? "hidden" : "visible";
    front.volume(isUploading(m.id) ? plan.sourceVolume * (this.source(this.index)?.volume ?? 1) * p.clip.volume : 0, this.mixer.ctx);
  }

  private source(i: number): Source | undefined {
    const id = this.plan?.placed[i]?.clip.media_id;
    return this.plan?.sources.find((s) => s.media_id === id);
  }

  private arrange(deck: Deck, p: Placed, m: Media): void {
    if (m.is_audio_only) return;
    const first = this.plan!.placed[0];
    const target = targetSize(this.plan!.canvas, this.plan!.media[first.clip.media_id] ?? undefined);
    const { rect, rest, clip } = pictureAt(this.plan!.canvas, p.clip, m, target, this.now, fitOf(this.plan!.sources, p.clip));
    Object.assign(deck.el.style, {
      ...boxAt(rest, rect, target),
      clipPath: clip ? `inset(${clip[1]}% ${100 - clip[0] - clip[2]}% ${100 - clip[1] - clip[3]}% ${clip[0]}%)` : "none",
    });
  }

  toggle(): void {
    if (usePlayer.getState().playing) this.pause();
    else this.play();
  }

  play(): void {
    const { plan } = this;
    if (!plan?.placed.length) return;
    this.unlock();
    const { time, duration } = usePlayer.getState();
    if (time >= duration - 0.05) this.seek(0);
    else if (this.decks[this.front].at !== this.index) this.seek(time);
    usePlayer.setState({ playing: true });
    this.layout();
    this.wait();
    this.lastTick = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
  }

  pause(): void {
    cancelAnimationFrame(this.raf);
    if (usePlayer.getState().playing) usePlayer.setState({ playing: false });
    for (const d of this.decks) d.rest();
    this.mixer.stop();
  }

  /** Browsers let sound begin only after a tap, and an element with sound only after one of its own. */
  private unlock(): void {
    this.mixer.unlock();
    if (this.unlocked) return;
    const decks = this.decks.filter((d) => d.el.src);
    this.unlocked = decks.length === 2;
    for (const d of decks) d.el.play().catch(() => {});
  }

  /** The picture and the first sounds are there, or it is no use to wait for them. */
  private ready(time: number): boolean {
    const waited = performance.now() - this.waiting;
    const deck = this.decks[this.front];
    if (this.media(this.index) && !deck.ready && !deck.el.error) return false;
    if (!this.mixer.audible && waited < WAKING) return false;
    return this.mixer.prepare(time) || waited > PATIENCE;
  }

  private tick = (): void => {
    const { plan, mixer } = this;
    if (!plan || !usePlayer.getState().playing) return;
    this.raf = requestAnimationFrame(this.tick);
    const now = performance.now();
    // A page in the background gets no frames. It goes on from where it was.
    if (now - this.lastTick > 1000 && mixer.running) this.wait();
    this.lastTick = now;
    if (!mixer.running) {
      const { time } = usePlayer.getState();
      if (!this.ready(time)) return this.decks[this.front].rest();
      mixer.start(time, this.slow.start);
      this.setOff = { what: "start", at: now };
    }
    const time = mixer.time();
    let p = plan.placed[this.index];
    while (time >= p.end - 1e-6) {
      const next = this.index + 1;
      if (next >= plan.placed.length) {
        this.pause();
        usePlayer.setState({ time: p.end });
        return;
      }
      if (!this.goTo(next)) {
        // Hold the last frame until the next clip can go on.
        this.wait();
        usePlayer.setState({ time: plan.placed[next].start });
        return;
      }
      p = plan.placed[next];
    }
    const deck = this.decks[this.front];
    const at = sourceTime(p, time);
    if (this.setOff && now - this.setOff.at > 250) {
      const { what } = this.setOff;
      this.setOff = null;
      if (!deck.over(at)) this.slow[what] = Math.min(0.25, Math.max(0, this.slow[what] + at - deck.el.currentTime));
    }
    if (deck.at >= 0 && !deck.over(at)) {
      if (!deck.follow(at, !!this.setOff)) {
        this.wait();
        this.stand(deck, this.index, at);
        usePlayer.setState({ time });
        return;
      }
      deck.run();
    }
    this.now = at;
    usePlayer.setState({ time });
    const m = p.clip.moves.length ? this.media(this.index) : null;
    if (m) this.arrange(deck, p, m);
    mixer.feed();
  };

  /** Show the next clip. False when its picture is not there yet. */
  private goTo(next: number): boolean {
    const { placed } = this.plan!;
    const [front, back] = [this.decks[this.front], this.decks[1 - this.front]];
    const from = placed[this.index].clip;
    const { clip } = placed[next];
    this.index = next;
    this.now = clip.in_sec;
    if (continues(from, clip) && !front.el.ended) {
      this.layout();
      return true;
    }
    if (back.at === next) {
      this.swap();
      front.rest();
      this.setOff = { what: "cut", at: performance.now() };
    } else this.stand(front, next, clip.in_sec);
    this.layout();
    this.prepare();
    return !this.media(next) || this.decks[this.front].ready;
  }
}

export const player = new Player();
(window as any).cutstormPlayer = { player, usePlayer };
