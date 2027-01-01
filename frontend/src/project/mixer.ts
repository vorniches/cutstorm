/** Plays the sound of an output, put together from the same places and numbers as in backend/app/clips_export.py.
 * The clock of its audio is the clock of the whole preview: the pictures follow it. */
import { Stretch } from "./stretch";
import type { Corner } from "./timeline";

const RATE = 48000;
/** Seconds of a file that come at once. The same as PIECE in backend/app/sound.py. */
const PIECE = 5;
/** Sound is handed over this long before it is heard, and fetched so long before. */
const AHEAD = 0.4;
const EARLY = 8;
/** From starting to the first sound. */
const LEAD = 0.04;
/** Played faster, the mix is made in parts of so many samples, and so many seconds before they are heard. */
const PART = RATE;
const MADE = 4;
/** Two minutes of sound take 46 MB. */
const KEPT = 48;
/** A sound that starts or stops abruptly at a cut clicks. The same as FADE in backend/app/clips_export.py. */
export const EDGE = 0.005;

/** One stretch of a file on the timeline of the output, in seconds. */
export type Lane = {
  key: string;
  file: string;
  start: number;
  end: number;
  /** The moment of the file that is heard at `start`. */
  from: number;
  volume: number;
  /** The file begins again after so many seconds. */
  loop?: number;
  fadeIn?: number;
  fadeOut?: number;
  /** How far it steps back under a voice. */
  corners?: Corner[];
};

type Chunk = { id: string; key: string; url: string; at: number; skip: number; count: number };

const frames = (sec: number) => Math.round(sec * RATE);

/** The parts of pieces that are heard between two times. All in samples. */
export function* chunks(lane: Lane, a: number, b: number): Generator<Chunk> {
  const [first, last] = [frames(lane.start), frames(lane.end)];
  const size = PIECE * RATE;
  const round = lane.loop ? Math.max(1, frames(lane.loop)) : 0;
  const from = frames(lane.from);
  // Before the file begins there is nothing.
  let at = first + Math.max(0, -from);
  if (at < a) {
    // Begin where a piece does, so that a chunk is the same one whenever it is asked for.
    const inFile = from + a - first;
    const pos = round ? inFile % round : inFile;
    at = Math.max(at, a - (pos % size));
  }
  while (at < Math.min(b, last)) {
    const inFile = from + at - first;
    const pos = round ? inFile % round : inFile;
    const piece = Math.floor(pos / size);
    const skip = pos - piece * size;
    const count = Math.min(size - skip, last - at, round ? round - pos : Infinity);
    yield { id: `${lane.key}:${at}`, key: lane.key, url: `/api/sound/${lane.file}/${piece}`, at, skip, count };
    at += count;
  }
}

export function gainAt(corners: Corner[], t: number): number {
  const i = corners.findIndex((c) => c[0] > t);
  if (i === 0) return corners[0][1];
  if (i < 0) return corners[corners.length - 1][1];
  const [[ta, a], [tb, b]] = [corners[i - 1], corners[i]];
  return a + ((b - a) * (t - ta)) / Math.max(1e-9, tb - ta);
}

const factor = (dB: number) => 10 ** (dB / 20);

type Channel = { volume: GainNode; last: GainNode };
/** Where all sounds meet. Listening more quietly changes `level`, and not what is measured before it. */
type Bus = { all: GainNode; level: GainNode; sides: AnalyserNode[] };
/** Sound that is played faster: from which moment, what is mixed next, and how much of it was handed over. In samples. */
type Fast = { from: number; stretch: Stretch; next: number; at: number; busy: boolean };

export class Mixer {
  ctx: AudioContext | null = null;
  private lanes: Lane[] = [];
  private pieces = new Map<string, AudioBuffer | "coming" | "failed">();
  private playing = new Map<string, AudioBufferSourceNode>();
  private channels = new Map<string, Channel>();
  /** The sample of the audio clock at which the output begins. */
  private zero = 0;
  /** Without audio the clock of the page has to do. */
  private since = 0;
  private from = 0;
  private loud = false;
  private last = 0;
  private bus: Bus | null = null;
  private fast: Fast | null = null;
  /** When the sound of `from` is heard, on the audio clock. */
  private began = 0;
  private wave = new Float32Array(2048);
  private loudness = 1;
  private rate = 1;
  /** The output begins again after so many seconds, without a gap. 0: it ends. */
  round = 0;
  /** How often it has begun again. */
  private lap = 0;
  running = false;

  /** How loud it is here. The export knows nothing of it. */
  set level(v: number) {
    this.loudness = v;
    if (this.bus) this.bus.level.gain.setTargetAtTime(v, this.ctx!.currentTime, 0.01);
  }

  get speed(): number {
    return this.rate;
  }
  /** Only while nothing runs. */
  set speed(v: number) {
    this.rate = v;
    this.fast = null;
  }

  /** The highest level of the last moments, in dB below what a file can hold. */
  peak(): number {
    let top = 0;
    if (this.running && this.bus) {
      for (const side of this.bus.sides) {
        side.getFloatTimeDomainData(this.wave);
        for (const v of this.wave) top = Math.max(top, Math.abs(v));
      }
    }
    return 20 * Math.log10(Math.max(1e-6, top));
  }

  private out(): AudioNode {
    const ctx = this.ctx!;
    if (ctx instanceof OfflineAudioContext) return ctx.destination;
    if (!this.bus) {
      const [all, level, split] = [ctx.createGain(), ctx.createGain(), ctx.createChannelSplitter(2)];
      // One channel would come out on the left only.
      all.channelCount = 2;
      all.channelCountMode = "explicit";
      level.gain.value = this.loudness;
      all.connect(level).connect(ctx.destination);
      all.connect(split);
      const sides = [0, 1].map((n) => {
        const node = ctx.createAnalyser();
        node.fftSize = this.wave.length;
        split.connect(node, n);
        return node;
      });
      this.bus = { all, level, sides };
    }
    return this.bus.all;
  }

  /** Has to be called from a tap: before that, browsers let nothing sound. */
  unlock(): void {
    if (!this.ctx) {
      const Context = window.AudioContext ?? (window as any).webkitAudioContext;
      this.ctx = new Context({ sampleRate: RATE, latencyHint: "interactive" });
      // Otherwise an iPhone with the ring switch off plays nothing.
      const session = (navigator as any).audioSession;
      if (session) session.type = "playback";
    }
    if (this.ctx!.state !== "running") void this.ctx!.resume().catch(() => {});
  }

  get audible(): boolean {
    return this.ctx?.state === "running";
  }

  /** True when only volumes changed, so that what plays can go on. */
  set(lanes: Lane[]): boolean {
    const shape = (l: Lane[]) => JSON.stringify(l.map(({ volume: _v, ...rest }) => rest));
    const same = shape(lanes) === shape(this.lanes);
    // What is mixed ahead has the old volumes in it.
    const kept = same && (this.speed === 1 || JSON.stringify(lanes) === JSON.stringify(this.lanes));
    this.lanes = lanes;
    if (!kept) this.fast = null;
    if (same) {
      for (const l of lanes) for (const lap of [this.lap, this.lap + 1]) {
        const c = this.channels.get(`${lap} ${l.key}`);
        if (c) c.volume.gain.setTargetAtTime(l.volume, this.ctx!.currentTime, 0.01);
      }
    }
    return kept;
  }

  /** Let it run from a time on, heard after so many seconds. */
  start(t: number, wait = LEAD): void {
    this.silence();
    this.loud = this.audible;
    if (this.loud) this.zero = Math.ceil((this.ctx!.currentTime + Math.max(0.01, wait - (this.ctx!.outputLatency || 0))) * RATE) - frames(t);
    this.since = performance.now();
    this.from = this.last = t;
    this.running = true;
    if (this.loud && this.speed !== 1) {
      this.began = Math.ceil((this.ctx!.currentTime + Math.max(0.01, wait - (this.ctx!.outputLatency || 0))) * RATE);
      if (this.fast?.from !== t || this.fast.at) this.fast = this.faster(t);
    }
    this.feed();
  }

  stop(): void {
    this.running = false;
    this.fast = null;
    this.silence();
  }

  private silence(): void {
    for (const node of this.playing.values()) node.stop();
    for (const c of this.channels.values()) c.last.disconnect();
    this.playing.clear();
    this.channels.clear();
  }

  /** The output is over and goes on from its beginning, whose first sounds were handed over already. */
  again(): void {
    for (const [key, c] of this.channels) {
      if (!key.startsWith(`${this.lap} `)) continue;
      c.last.disconnect();
      this.channels.delete(key);
    }
    this.lap++;
    this.zero += frames(this.round);
    this.from -= this.round;
    this.last -= this.round;
  }

  /** What is heard now, in seconds of the output. */
  time(): number {
    if (!this.running) return this.last;
    const { ctx } = this;
    // The audio came after the picture had started, or a call has taken it away.
    if (this.loud !== this.audible) this.start(this.last);
    const late = ctx?.outputLatency || 0;
    const t = !this.loud ? this.from + (this.speed * (performance.now() - this.since)) / 1000
      : this.speed === 1 ? ctx!.currentTime - this.zero / RATE - late
      : this.from + this.speed * (ctx!.currentTime - this.began / RATE - late);
    this.last = Math.max(this.last, t);
    return this.last;
  }

  /** Playing can begin at this time. */
  ready(t: number): boolean {
    if (!this.prepare(t)) return false;
    if (this.speed === 1 || !this.audible) return true;
    if (this.fast?.from !== t) this.fast = this.faster(t);
    void this.mixAhead();
    return this.fast.next > frames(t);
  }

  /** Fetch what will be heard from a time on. True when the beginning of it is here. */
  prepare(t: number): boolean {
    let here = true;
    const wanted = new Set<string>();
    for (const lane of this.lanes) {
      if (!lane.volume) continue;
      const over = this.round ? t + EARLY - this.round : 0;
      for (const c of [...chunks(lane, frames(t), frames(t + EARLY)), ...(over > 0 ? chunks(lane, 0, frames(over)) : [])]) {
        const piece = this.pieces.get(c.url);
        wanted.add(c.url);
        if (!piece) void this.fetch(c.url);
        else if (typeof piece === "object") {
          // The least used one is the first.
          this.pieces.delete(c.url);
          this.pieces.set(c.url, piece);
        }
        if ((!piece || piece === "coming") && c.at < frames(t + AHEAD) && c.at + c.count > frames(t)) here = false;
      }
    }
    for (const [url, piece] of this.pieces) {
      if (this.pieces.size <= KEPT) break;
      if (!wanted.has(url) && piece !== "coming") this.pieces.delete(url);
    }
    return here;
  }

  private async fetch(url: string): Promise<void> {
    this.pieces.set(url, "coming");
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(String(r.status));
      const data = new Int16Array(await r.arrayBuffer());
      const count = data.length >> 1;
      const buffer = new AudioBuffer({ length: Math.max(1, count), numberOfChannels: 2, sampleRate: RATE });
      for (const side of [0, 1]) {
        const to = buffer.getChannelData(side);
        for (let i = 0; i < count; i++) to[i] = data[2 * i + side] / 32768;
      }
      this.pieces.set(url, buffer);
    } catch {
      this.pieces.set(url, "failed");
      setTimeout(() => this.pieces.get(url) === "failed" && this.pieces.delete(url), 3000);
    }
  }

  /** Hand over what is heard soon. */
  feed(): void {
    if (!this.running) return;
    const now = this.last;
    this.prepare(now);
    if (!this.loud || !this.audible) return;
    if (this.speed !== 1) {
      void this.mixAhead();
      return this.handOverFaster();
    }
    const soonest = Math.ceil((this.ctx!.currentTime + 0.005) * RATE) - this.zero;
    const until = Math.max(soonest, frames(now)) + frames(AHEAD);
    this.handOver(soonest, until);
    const round = frames(this.round);
    if (round && until > round) this.handOver(Math.max(0, soonest - round), until - round, 1);
  }

  /** `on` is 1 for the beginning that follows the end. */
  private handOver(soonest: number, until: number, on = 0): void {
    const ctx = this.ctx!;
    const lap = this.lap + on;
    const zero = this.zero + on * frames(this.round);
    for (const lane of this.lanes) {
      if (!lane.volume) continue;
      for (const c of chunks(lane, soonest, until)) {
        const piece = this.pieces.get(c.url);
        const id = `${lap} ${c.id}`;
        if (this.playing.has(id) || typeof piece !== "object") continue;
        const late = Math.max(0, soonest - c.at);
        const count = Math.min(c.count, piece.length - c.skip) - late;
        if (count <= 0) continue;
        const node = ctx.createBufferSource();
        node.buffer = piece;
        node.connect(this.channel(lane, soonest, lap, zero).volume);
        node.onended = () => this.playing.get(id) === node && (lap < this.lap || !(this.last < (c.at + c.count) / RATE)) && this.playing.delete(id);
        node.start((zero + c.at + late) / RATE, (c.skip + late) / RATE, count / RATE);
        this.playing.set(id, node);
      }
    }
  }

  private faster(t: number): Fast {
    return { from: t, stretch: new Stretch(this.speed), next: frames(t), at: 0, busy: false };
  }

  /** Mix the next part, once its sounds are here. */
  private async mixAhead(): Promise<void> {
    const f = this.fast;
    if (!f || f.busy || f.next > frames((this.running ? this.last : f.from) + MADE)) return;
    for (const lane of this.lanes) {
      if (!lane.volume) continue;
      for (const c of chunks(lane, f.next, f.next + PART)) {
        const piece = this.pieces.get(c.url);
        if (!piece || piece === "coming") return;
      }
    }
    f.busy = true;
    const mix = new Mixer();
    // Begin a little earlier, so that nothing at the very start is late.
    const lead = RATE / 10;
    const ctx = new OfflineAudioContext(2, lead + PART, RATE);
    mix.ctx = ctx as unknown as AudioContext;
    mix.lanes = this.lanes;
    mix.pieces = this.pieces;
    mix.zero = lead - f.next;
    mix.handOver(f.next - lead, f.next + PART);
    const made = await ctx.startRendering();
    f.busy = false;
    if (this.fast !== f) return;
    f.stretch.push([made.getChannelData(0).slice(lead), made.getChannelData(1).slice(lead)]);
    f.next += PART;
    if (this.running) this.feed();
  }

  private handOverFaster(): void {
    const [f, ctx] = [this.fast!, this.ctx!];
    while (this.began + f.at < (ctx.currentTime + AHEAD) * RATE) {
      const sides = f.stretch.pull();
      if (!sides) return;
      const count = sides[0].length;
      const id = `fast ${f.at}`;
      const when = (this.began + f.at) / RATE;
      f.at += count;
      const late = Math.max(0, ctx.currentTime + 0.005 - when);
      if (late >= count / RATE) continue;
      const buffer = new AudioBuffer({ length: count, numberOfChannels: 2, sampleRate: RATE });
      sides.forEach((x, n) => buffer.getChannelData(n).set(x));
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(this.out());
      node.onended = () => this.playing.get(id) === node && this.playing.delete(id);
      node.start(when + late, late);
      this.playing.set(id, node);
    }
  }

  private channel(lane: Lane, now: number, lap: number, zero: number): Channel {
    const key = `${lap} ${lane.key}`;
    const found = this.channels.get(key);
    if (found) return found;
    const ctx = this.ctx!;
    const volume = ctx.createGain();
    volume.gain.value = lane.volume;
    let last = volume;
    const add = () => {
      const node = ctx.createGain();
      last.connect(node);
      last = node;
      return node.gain;
    };
    const { start, end, fadeIn = 0, fadeOut = 0, corners } = lane;
    const t0 = Math.max(start, now / RATE);
    const when = (t: number) => zero / RATE + t;
    if (fadeIn || fadeOut) {
      const at = (t: number) => Math.max(0, Math.min(1, fadeIn ? (t - start) / fadeIn : 1, fadeOut ? (end - t) / fadeOut : 1));
      const gain = add();
      gain.setValueAtTime(at(t0), when(t0));
      for (const t of [start + fadeIn, end - fadeOut, end]) if (t > t0) gain.linearRampToValueAtTime(at(t), when(t));
    }
    if (corners?.length) {
      const gain = add();
      gain.setValueAtTime(factor(gainAt(corners, t0)), when(t0));
      // A straight line in dB.
      for (const [t, dB] of corners) if (t > t0) gain.exponentialRampToValueAtTime(factor(dB), when(t));
    }
    last.connect(this.out());
    const made = { volume, last };
    this.channels.set(key, made);
    return made;
  }
}
