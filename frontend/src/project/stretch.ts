/** Makes sound shorter without raising its pitch: pieces of it are laid over each other where they are most alike. */

/** Length of a piece, and how far around its place a better one is looked for. In samples at 48 kHz. */
const HOP = 1200;
const SEEK = 720;
/** So many pieces come at once: 0.2 s. */
const PIECES = 8;

const RISE = Float32Array.from({ length: HOP }, (_, i) => 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / HOP));

type Stereo = [Float32Array, Float32Array];

export class Stretch {
  private sound: Stereo = [new Float32Array(0), new Float32Array(0)];
  /** The place of its first sample in all that came. */
  private base = 0;
  private count = 0;
  /** Where the last piece would go on. */
  private onward = 0;

  constructor(private speed: number) {}

  push(more: Stereo): void {
    const old = Math.max(0, Math.min(this.onward, Math.floor(this.count * HOP * this.speed) - SEEK) - this.base);
    this.sound = this.sound.map((had, side) => {
      const now = new Float32Array(had.length - old + more[side].length);
      now.set(had.subarray(old));
      now.set(more[side], had.length - old);
      return now;
    }) as Stereo;
    this.base += old;
  }

  /** The next 0.2 s, or null when more has to come first. */
  pull(): Stereo | null {
    const last = Math.ceil((this.count + PIECES - 1) * HOP * this.speed);
    if (last + SEEK + 2 * HOP > this.base + this.sound[0].length) return null;
    const out: Stereo = [new Float32Array(PIECES * HOP), new Float32Array(PIECES * HOP)];
    for (let k = 0; k < PIECES; k++, this.count++) {
      const at = this.count ? this.alike(Math.round(this.count * HOP * this.speed)) : 0;
      for (const side of [0, 1]) {
        const x = this.sound[side];
        const [from, to] = [this.onward - this.base, at - this.base];
        for (let i = 0; i < HOP; i++) out[side][k * HOP + i] = x[from + i] * (1 - RISE[i]) + x[to + i] * RISE[i];
      }
      this.onward = at + HOP;
    }
    return out;
  }

  /** The place near this one that sounds most like what the last piece goes on with. */
  private alike(ideal: number): number {
    const [l, r] = this.sound;
    const from = this.onward - this.base;
    const score = (at: number, step: number) => {
      let [same, loud] = [0, 1e-9];
      for (let i = 0; i < HOP; i += step) {
        const y = l[at + i] + r[at + i];
        same += (l[from + i] + r[from + i]) * y;
        loud += y * y;
      }
      return same / Math.sqrt(loud);
    };
    const best = (a: number, b: number, by: number, step: number) => {
      let [found, top] = [Math.max(0, a), -Infinity];
      for (let at = Math.max(0, a); at <= b; at += by) {
        const s = score(at, step);
        if (s > top) [found, top] = [at, s];
      }
      return found;
    };
    const middle = ideal - this.base;
    const near = best(middle - SEEK, middle + SEEK, 4, 4);
    return this.base + best(near - 3, Math.min(near + 3, middle + SEEK), 1, 2);
  }
}
