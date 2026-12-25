/** What the editor plays is what the export sounds like. */
import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { closePanel, expect, exportAll, files, panel, saved, start, test, time } from "./helpers";

const RATE = 48000;

/** The left channel of a file. */
const heardIn = (file: string): Float32Array => {
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-map", "0:a", "-ar", String(RATE), "-af", "pan=mono|c0=c0", "-f", "f32le", "-"], { maxBuffer: 1 << 28 });
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
};

/** The left channel of what the mixer of the page plays, without waiting for it. */
async function played(page: Page): Promise<Float32Array> {
  const text = await page.evaluate(async (rate) => {
    const { player, usePlayer } = (window as any).cutstormPlayer;
    const { duration } = usePlayer.getState();
    const mixer = new player.mixer.constructor();
    mixer.set(player.mixer.lanes);
    for (let t = 0; t < duration; t += 4) while (!mixer.prepare(t)) await new Promise((r) => setTimeout(r, 20));
    const lead = 0.1;
    mixer.ctx = new OfflineAudioContext(2, Math.ceil((duration + lead) * rate), rate);
    Object.defineProperty(mixer, "audible", { value: true });
    mixer.start(0);
    const zero = mixer.zero;
    mixer.last = duration;
    mixer.feed();
    const left = (await mixer.ctx.startRendering()).getChannelData(0).slice(zero);
    const bytes = new Uint8Array(left.buffer);
    let out = "";
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(out);
  }, RATE);
  const raw = Buffer.from(text, "base64");
  return new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length));
}

const power = (x: Float32Array, y: Float32Array | null, a: number, b: number) => {
  let sum = 0;
  for (let i = a; i < b; i++) sum += (x[i] - (y ? y[i] : 0)) ** 2;
  return sum / (b - a);
};

test("the editor sounds like the export", async ({ page }) => {
  await start(page, [files.camera(), files.small()[0]]);
  await page.getByTestId("view-edit").click();
  await panel(page, "sound");
  await page.getByTestId("add-track").setInputFiles(files.song());
  await expect(page.getByTestId("track")).toHaveCount(1);
  await page.getByTestId("track-role-music").click();
  await expect(page.getByTestId("track-duck")).toHaveValue("12");
  await closePanel(page);
  await panel(page, "inserts");
  await page.getByTestId("add-effect").setInputFiles(files.whoosh());
  await expect(page.getByTestId("effect-volume")).toBeVisible();
  const p = await saved(page);
  const o = p.outputs[0];
  const [a, b] = p.sources.map((s: any) => s.media_id);
  const clip = (id: string, media_id: string, in_sec: number, out_sec: number, volume = 1) => ({ id, media_id, in_sec, out_sec, volume });
  o.clips = [clip("a", a, 1, 4), clip("b", b, 0.4, 1.6, 0.3), clip("c", a, 4, 6), clip("d", a, 6, 9.5)];
  o.tracks[0] = { ...o.tracks[0], volume: 0.4, start: { clip: "a", at: 1.5 }, end: { clip: "d", at: 9 }, in_sec: 2, loop: true, fade_in: 0.7, fade_out: 1.5 };
  o.effects[0] = { ...o.effects[0], at: { clip: "c", at: 4 }, volume: 0.5 };
  o.inserts = [{ id: "i", media_id: b, start: { clip: "c", at: 4.5 }, end: 1, in_sec: 0.2, volume: 0.2 }];
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("clip")).toHaveCount(4);
  await expect.poll(() => page.evaluate(() => (window as any).cutstormPlayer.player.mixer.lanes.find((l: any) => l.corners)?.corners.length ?? 0)).toBeGreaterThan(3);
  const here = await played(page);
  const [file] = await exportAll(page);
  const there = heardIn(file);
  // Every half second: what is left of the one without the other is the loss of the compression.
  for (let i = 0; i + RATE / 2 <= 9.5 * RATE; i += RATE / 2) {
    const loud = power(there, null, i, i + RATE / 2);
    expect(10 * Math.log10(power(here, there, i, i + RATE / 2) / Math.max(loud, 1e-5)), `at ${i / RATE} s`).toBeLessThan(-14);
  }
});

test("music is placed on the clips, and stays there", async ({ page }) => {
  await start(page, files.small().slice(0, 2));
  await page.getByTestId("view-edit").click();
  await panel(page, "sound");
  await page.getByTestId("add-track").setInputFiles(files.song());
  await expect(page.getByTestId("track-heard")).toContainText("Heard from 0:00 to 0:05");
  const seek = (t: number) => page.evaluate((x) => (window as any).cutstormPlayer.player.seek(x), t);
  await seek(2.5);
  await page.getByTestId("track-from-here").click();
  await expect(page.getByTestId("track-heard")).toContainText("Heard from 0:02 to 0:05");
  let o = (await saved(page)).outputs[0];
  expect(o.tracks[0].start).toMatchObject({ clip: o.clips[1].id, at: 0.5 });
  await closePanel(page);
  // Without the clip before it, it comes earlier.
  await seek(1);
  await page.getByTestId("tool-delete").click();
  await panel(page, "sound");
  await expect(page.getByTestId("track-heard")).toContainText("Heard from 0:00 to 0:03");
  // And when its own clip goes, the music does not.
  await page.getByTestId("undo").click();
  await closePanel(page);
  await seek(3);
  await page.getByTestId("tool-delete").click();
  o = (await saved(page)).outputs[0];
  expect(o.tracks[0].start).toMatchObject({ clip: o.clips[0].id });
  await panel(page, "sound");
  await page.getByTestId("track-all").click();
  await expect(page.getByTestId("track-heard")).toContainText("Heard from 0:00 to 0:02");
});

test("a cleaned voice takes the place of the sound, and back", async ({ page }) => {
  await start(page, files.camera());
  await page.getByTestId("view-edit").click();
  await panel(page, "sound");
  await page.locator("label", { has: page.getByTestId("source-clean") }).click();
  await expect(page.getByTestId("track")).toHaveCount(1);
  let [s] = (await saved(page)).sources;
  expect(s.volume).toBe(0);
  expect(s.linked_tracks[0]).toMatchObject({ raw: "source", volume: 1, offset: 0 });
  await closePanel(page);
  await page.getByTestId("play").click();
  await expect.poll(async () => (await time(page))[0]).toBeGreaterThan(1);
  await page.getByTestId("play").click();
  await panel(page, "sound");
  await page.locator("label", { has: page.getByTestId("track-clean") }).click();
  await expect(page.getByTestId("track")).toHaveCount(0);
  [s] = (await saved(page)).sources;
  expect(s).toMatchObject({ volume: 1, linked_tracks: [] });
});

test("the picture keeps to the sound over cuts", async ({ page }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  const p = await saved(page);
  const [c] = p.outputs[0].clips;
  p.outputs[0].clips = [[2, 4], [10, 11.5], [6, 9]].map(([in_sec, out_sec], i) => ({ ...c, id: `c${i}`, in_sec, out_sec }));
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("clip")).toHaveCount(3);
  await page.getByTestId("play").click();
  const far = await page.evaluate(async () => {
    const { player, usePlayer } = (window as any).cutstormPlayer;
    const out: [number, number][] = [];
    for (const since = performance.now(); performance.now() - since < 15000;) {
      await new Promise((r) => requestAnimationFrame(r));
      const { time, playing } = usePlayer.getState();
      if (!playing) break;
      const placed = player.plan.placed[player.index];
      if (player.mixer.running && time < placed.end) out.push([time, player.decks[player.front].el.currentTime - (placed.clip.in_sec + time - placed.start)]);
    }
    return out;
  });
  expect(far[far.length - 1][0]).toBeGreaterThan(6.3);
  const off = far.map(([, d]) => Math.abs(d)).sort((x, y) => x - y);
  expect(off[Math.floor(off.length / 2)]).toBeLessThan(0.05);
  expect(off[Math.floor(off.length * 0.95)]).toBeLessThan(0.2);
});
