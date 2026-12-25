/** Plays an output: one <video> shows a clip while the other waits at the start of the next. */
import { create } from "zustand";
import { mediaUrl } from "./media";
import { boxAt } from "./box";
import { clipAt, continues, durationOf, fitOf, pictureAt, sourceTime, targetSize, type Placed } from "./timeline";
import type { CanvasConfig } from "../captions/types";
import type { Effect, Media, Source, Track } from "./types";

export const usePlayer = create<{ time: number; playing: boolean; duration: number; peeking: boolean }>(() => ({ time: 0, playing: false, duration: 0, peeking: false }));

export type Plan = {
  placed: Placed[];
  media: Record<string, Media | null>;
  sources: Source[];
  canvas: CanvasConfig;
  /** Laid under the whole output. */
  tracks: Track[];
  sourceVolume: number;
  /** Short sounds and when they start. */
  effects: { effect: Effect; start: number }[];
};

const DRIFT = 0.12;
/** Sound effects are handed over this long before they are heard. */
const AHEAD = 0.3;
/** A voice this far from the lips is seen. */
const LIPS = 0.09;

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
  volume(v: number, ctx: AudioContext | null): void {
    this.gain = setVolume(this.el, v, ctx, this.gain);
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

/** `delay`: how long the last jump took, in seconds. Safari needs most of one, and the picture does not wait. */
type Sound = { el: HTMLAudioElement; gain: GainNode | null; delay: number };

function newSound(url: string): Sound {
  const s: Sound = { el: new Audio(url), gain: null, delay: 0 };
  let since = 0;
  s.el.preload = "auto";
  s.el.addEventListener("seeking", () => (since = performance.now()));
  s.el.addEventListener("seeked", () => (s.delay = Math.min(1.5, (performance.now() - since) / 1000)));
  return s;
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
  private ctx: AudioContext | null = null;
  private sounds = new Map<string, Sound>();
  private stage: HTMLElement | null = null;
  /** Decoded beforehand: an audio element can start a tenth of a second late, and on a hit that is heard. */
  private buffers = new Map<string, AudioBuffer | null>();
  private ringing = new Map<string, AudioBufferSourceNode>();

  attach(stage: HTMLElement): () => void {
    this.stage = stage;
    for (const d of this.decks) stage.appendChild(d.el);
    this.layout();
    return () => {
      if (this.stage === stage) this.pause();
    };
  }

  setPlan(plan: Plan | null): void {
    this.plan = plan;
    for (const d of this.decks) d.at = -1;
    for (const { effect } of plan?.effects ?? []) void this.fetchEffect(effect.track_id);
    const duration = plan ? durationOf(plan.placed) : 0;
    usePlayer.setState({ duration });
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
    this.syncSounds(true);
    this.ring(true);
    if (usePlayer.getState().playing) void this.decks[this.front].el.play().catch(() => {});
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
    back.el.pause();
    if (next >= 0 && back.at !== next) this.stand(back, next, this.plan!.placed[next].clip.in_sec);
    else if (next < 0) back.at = -1;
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
    front.volume(plan.sourceVolume * (this.source(this.index)?.volume ?? 1) * p.clip.volume, this.ctx);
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
    this.decks[this.front].el.play().catch((err) => {
      if (err?.name === "NotAllowedError") this.pause();
    });
    this.syncSounds(true);
    this.ring(true);
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.tick);
  }

  pause(): void {
    cancelAnimationFrame(this.raf);
    if (usePlayer.getState().playing) usePlayer.setState({ playing: false });
    for (const d of this.decks) d.el.pause();
    for (const s of this.sounds.values()) s.el.pause();
    this.ring(true);
  }

  /** Browsers let an element play only after a tap started it, each one separately. */
  private unlock(): void {
    const { plan } = this;
    const volumes = [
      ...plan!.tracks.map((t) => t.volume),
      ...plan!.placed.flatMap((p, i) => {
        const s = this.source(i);
        return [plan!.sourceVolume * (s?.volume ?? 1), ...(s?.linked_tracks ?? []).map((t) => t.volume)].map((v) => v * p.clip.volume);
      }),
    ];
    if (!this.ctx && (plan!.effects.length || volumes.some((v) => v !== 0 && v !== 1))) {
      const Context = window.AudioContext ?? (window as any).webkitAudioContext;
      this.ctx = new Context();
      // Otherwise an iPhone with the ring switch off plays nothing.
      const session = (navigator as any).audioSession;
      if (session) session.type = "playback";
    }
    if (this.ctx?.state !== "running") void this.ctx?.resume();
    if (this.unlocked) return;
    this.unlocked = true;
    const back = this.decks[1 - this.front].el;
    if (back.src) back.play().then(() => usePlayer.getState().playing && this.decks[this.front].el !== back && back.pause()).catch(() => (this.unlocked = false));
    else this.unlocked = false;
  }

  private tick = (): void => {
    const { plan } = this;
    if (!plan || !usePlayer.getState().playing) return;
    this.raf = requestAnimationFrame(this.tick);
    const p = plan.placed[this.index];
    const { el } = this.decks[this.front];
    if (el.seeking || el.readyState < 2) return;
    const left = p.clip.out_sec - el.currentTime;
    if (left > 0.012 && !el.ended) {
      usePlayer.setState({ time: Math.min(p.start + Math.max(0, el.currentTime - p.clip.in_sec), p.end) });
      const m = p.clip.moves.length ? this.media(this.index) : null;
      if (m) {
        this.now = el.currentTime;
        this.arrange(this.decks[this.front], p, m);
      }
      this.syncSounds();
      this.ring();
      return;
    }
    const next = this.index + 1;
    if (next >= plan.placed.length) {
      this.pause();
      usePlayer.setState({ time: p.end });
      return;
    }
    if (continues(p.clip, plan.placed[next].clip) && !el.ended) {
      this.index = next;
      this.now = el.currentTime;
      this.layout();
      return;
    }
    const back = this.decks[1 - this.front];
    if (back.at === next) {
      if (!back.ready) {
        el.pause(); // hold the last frame until the next clip can go on
        return;
      }
      void back.el.play().catch(() => {});
      this.swap();
      this.index = next;
      this.now = plan.placed[next].clip.in_sec;
      this.layout();
      el.pause();
      this.prepare();
    } else {
      this.index = next;
      this.stand(this.decks[this.front], next, plan.placed[next].clip.in_sec);
      this.layout();
      void el.play().catch(() => {});
      this.prepare();
    }
    usePlayer.setState({ time: plan.placed[next].start });
    this.syncSounds(true);
  };

  private async fetchEffect(id: string): Promise<void> {
    if (this.buffers.has(id)) return;
    this.buffers.set(id, null);
    try {
      const data = await fetch(`/api/extra-audio/${id}`).then((r) => r.arrayBuffer());
      // One that never plays can decode before anybody has touched the page.
      this.buffers.set(id, await new OfflineAudioContext(2, 1, 48000).decodeAudioData(data));
    } catch {
      this.buffers.delete(id);
    }
  }

  /** Start the effects that are due soon. After a jump the old ones stop, and those under way go on from their middle. */
  private ring(jump = false): void {
    const { ctx, plan } = this;
    const { time, playing } = usePlayer.getState();
    if (jump) {
      for (const node of this.ringing.values()) node.stop();
      this.ringing.clear();
    }
    if (!playing || !ctx || !plan) return;
    for (const { effect, start } of plan.effects) {
      const wait = start - time;
      if (wait > AHEAD || this.ringing.has(effect.id) || effect.volume === 0) continue;
      const buffer = this.buffers.get(effect.track_id);
      if (!buffer || -wait >= buffer.duration) continue;
      const node = ctx.createBufferSource();
      const gain = ctx.createGain();
      node.buffer = buffer;
      gain.gain.value = effect.volume;
      node.connect(gain).connect(ctx.destination);
      node.start(ctx.currentTime + Math.max(0, wait), Math.max(0, -wait));
      this.ringing.set(effect.id, node);
    }
  }

  private syncSounds(jump = false): void {
    const { plan } = this;
    const { time, playing } = usePlayer.getState();
    if (!plan) return;
    const p = plan.placed[this.index];
    const linked = this.source(this.index)?.linked_tracks ?? [];
    const wanted = new Map<string, [Track, number, number]>();
    for (const t of linked) wanted.set(t.id, [t, sourceTime(p, time) + t.offset, t.volume * p.clip.volume]);
    for (const t of plan.tracks) wanted.set(t.id, [t, time, t.volume]);
    for (const [id, s] of this.sounds) if (!wanted.has(id)) s.el.pause();
    for (const [id, [track, at, volume]] of wanted) {
      let s = this.sounds.get(id);
      if (!s) {
        s = newSound(`/api/extra-audio/${id}`);
        this.sounds.set(id, s);
      }
      s.gain = setVolume(s.el, volume, this.ctx, s.gain);
      const over = at < 0 || (track.duration != null && at >= track.duration);
      const drift = linked.includes(track) ? LIPS : DRIFT;
      let late = at - s.el.currentTime;
      // A sound that is a little ahead waits for the picture. Any other distance takes a jump, and
      // while playing the jump aims at where the picture will be by then.
      if ((jump ? Math.abs(late) > 0.03 : late > drift || late < -2) && !s.el.seeking && !over) {
        s.el.currentTime = playing ? at + s.delay : at;
        late = at - s.el.currentTime;
      }
      const early = -late > (s.el.paused ? 0.01 : drift);
      if (!playing || over || early) s.el.pause();
      else if (s.el.paused) void s.el.play().catch(() => {});
    }
  }
}

export const player = new Player();
(window as any).cutstormPlayer = { player, usePlayer };
