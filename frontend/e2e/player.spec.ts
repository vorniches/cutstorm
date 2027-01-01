/** The buttons under the video. */
import type { Page } from "@playwright/test";
import { expect, files, isPhone, saved, start, test, time } from "./helpers";

const state = (page: Page) => page.evaluate(() => {
  const { usePlayer } = (window as any).cutstormPlayer;
  const { time, playing, loop, speed, muted, volume } = usePlayer.getState();
  return { time, playing, loop, speed, muted, volume };
});
const at = async (page: Page) => (await state(page)).time;
const seek = (page: Page, t: number) => page.evaluate((x) => (window as any).cutstormPlayer.player.seek(x), t);

async function open(page: Page, input: string[] = files.small().slice(0, 2)): Promise<void> {
  await start(page, input);
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("clip")).toHaveCount(input.length);
}

test("a stop goes back to where playing began, and then to the beginning", async ({ page }) => {
  await open(page);
  await seek(page, 1);
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(1.6);
  await page.getByTestId("stop").click();
  expect(await state(page)).toMatchObject({ time: 1, playing: false });
  await page.getByTestId("stop").click();
  expect(await at(page)).toBe(0);
});

test("from cut to cut", async ({ page }) => {
  await open(page);
  const [, total] = await time(page);
  await page.getByTestId("cut-after").click();
  expect(await at(page)).toBeCloseTo(2, 1);
  await page.getByTestId("cut-after").click();
  expect(await at(page)).toBeCloseTo(total, 1);
  await page.getByTestId("cut-before").click();
  await page.getByTestId("cut-before").click();
  expect(await at(page)).toBe(0);
});

test("a clip and a cut are repeated", async ({ page }) => {
  await open(page);
  await seek(page, 1.4);
  await page.getByTestId("listening").click();
  await page.getByTestId("repeat-clip").click();
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(1.7);
  // The clip is 2 s long: after its end comes its beginning.
  await expect.poll(() => at(page), { intervals: [50] }).toBeLessThan(1);
  expect((await state(page)).playing).toBe(true);
  await page.getByTestId("play").click();
  await page.getByTestId("repeat-cut").click();
  await seek(page, 3.6);
  await page.getByTestId("play").click();
  await expect.poll(() => at(page), { intervals: [50] }).toBeLessThan(1.5);
  await page.getByTestId("repeat-cut").click();
  expect((await state(page)).loop).toBeNull();
});

test("the whole video is repeated without a gap", async ({ page }) => {
  await open(page);
  const { total } = await page.evaluate(() => ({ total: (window as any).cutstormPlayer.usePlayer.getState().duration }));
  // The first play of all lets the waiting clip run on for a moment. That is not a matter of repeating.
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(0.3);
  await page.getByTestId("play").click();
  await seek(page, total - 1.5);
  await page.getByTestId("repeat-video").click();
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(total - 1.2);
  const seen = await page.evaluate(async () => {
    const { player, usePlayer } = (window as any).cutstormPlayer;
    let [stops, laps, last] = [0, 0, usePlayer.getState().time];
    let [far, step] = [0, 0];
    let before = performance.now();
    const until = before + 5000;
    while (performance.now() < until && !(laps && last > 1)) {
      await new Promise((r) => requestAnimationFrame(r));
      const now = performance.now();
      const { time, duration } = usePlayer.getState();
      if (!player.mixer.running) stops++;
      if (time < last) {
        laps++;
        // The clock of the sound went on over the seam.
        step = Math.abs(time + duration - last - (now - before) / 1000);
        last = time;
      }
      if (laps && time > 0.5) far = Math.max(far, Math.abs(player.decks[player.front].el.currentTime - time));
      [last, before] = [time, now];
    }
    const starts = [...player.mixer.playing.keys()].filter((k: string) => k.startsWith("1 ")).length;
    return { stops, laps, far, step, starts };
  });
  expect(seen).toMatchObject({ stops: 0, laps: 1 });
  expect(seen.starts).toBeGreaterThan(0);
  expect(seen.step).toBeLessThan(0.08);
  expect(seen.far).toBeLessThan(0.25);
  expect((await state(page)).playing).toBe(true);
  await page.getByTestId("repeat-video").click();
  expect((await state(page)).loop).toBeNull();
});

test("played faster, it keeps its pitch and the picture", async ({ page }) => {
  await open(page, [files.long()]);
  await page.getByTestId("listening").click();
  await page.getByTestId("speed-2").click();
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(1);
  const [ran, far] = await page.evaluate(async () => {
    const { player, usePlayer } = (window as any).cutstormPlayer;
    const now = () => usePlayer.getState().time;
    const since = performance.now();
    const off: number[] = [];
    // A busy computer may have to wait for the picture. That is not a matter of speed.
    let [real, video] = [0, 0];
    let last = { real: since, video: now(), began: 0 };
    while (performance.now() - since < 4000) {
      await new Promise((r) => requestAnimationFrame(r));
      const next = { real: performance.now(), video: now(), began: player.mixer.running ? player.mixer.began : 0 };
      if (next.began && next.began === last.began) [real, video] = [real + next.real - last.real, video + next.video - last.video];
      last = next;
      off.push(Math.abs(player.decks[player.front].el.currentTime - next.video));
    }
    return [(1000 * video) / real, off.sort((a, b) => a - b)[off.length >> 1]];
  });
  expect(ran).toBeGreaterThan(1.8);
  expect(ran).toBeLessThan(2.2);
  expect(far).toBeLessThan(0.12);
  // The file is a tone of 300 Hz. Listen to what is handed over.
  const [pitch, holes] = await page.evaluate(async () => {
    const { player } = (window as any).cutstormPlayer;
    const { mixer } = player;
    const parts: Float32Array[] = [];
    const pull = mixer.fast.stretch.pull;
    mixer.fast.stretch.pull = function () {
      const made = pull.call(this);
      if (made) parts.push(made[0]);
      return made;
    };
    await new Promise((r) => setTimeout(r, 2000));
    const x = parts.flatMap((p) => [...p]);
    let turns = 0;
    let quiet = 0;
    for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) turns++;
    for (let i = 0; i + 480 < x.length; i += 480) if (Math.max(...x.slice(i, i + 480)) < 0.02) quiet++;
    return [(turns * 48000) / x.length, quiet];
  });
  expect(pitch).toBeGreaterThan(294);
  expect(pitch).toBeLessThan(306);
  expect(holes).toBe(0);
});

test("listening more quietly changes only what is heard here", async ({ page }) => {
  await open(page);
  if (isPhone(page)) await page.getByTestId("listening").click();
  const seen = (id: string) => page.getByTestId(id).locator("visible=true");
  await seen("listening-volume").fill("0.4");
  await page.getByTestId("play").click();
  await expect.poll(() => page.evaluate(() => (window as any).cutstormPlayer.player.peak())).toBeGreaterThan(-40);
  await seen("mute").click();
  expect(await state(page)).toMatchObject({ muted: true, volume: 0.4 });
  // The level is that of the video, not of the loudspeaker.
  expect(await page.evaluate(() => (window as any).cutstormPlayer.player.peak())).toBeGreaterThan(-40);
  await page.reload();
  await page.getByTestId("editor").waitFor();
  expect(await state(page)).toMatchObject({ muted: false, volume: 0.4 });
});

test("the video fills the screen, and leaves it", async ({ page }) => {
  await open(page);
  const small = (await page.getByTestId("stage").boundingBox())!;
  await page.getByTestId("full-screen").click();
  await expect.poll(async () => (await page.getByTestId("stage").boundingBox())!.height).toBeGreaterThan(small.height * 1.2);
  await page.getByTestId("play").click();
  await expect.poll(() => at(page)).toBeGreaterThan(0.3);
  await page.getByTestId("full-screen").click();
  await expect.poll(async () => Math.round((await page.getByTestId("stage").boundingBox())!.height)).toBe(Math.round(small.height));
});

test("keys of the player", async ({ page }) => {
  test.skip(isPhone(page), "a phone has no keys");
  await open(page);
  await page.keyboard.press("ArrowDown");
  expect(await at(page)).toBeCloseTo(2, 1);
  await page.keyboard.press("Space");
  await expect.poll(() => at(page)).toBeGreaterThan(2.4);
  await page.keyboard.press("Shift+Space");
  expect(await state(page)).toMatchObject({ playing: false });
  expect(await at(page)).toBeCloseTo(2, 1);
  await page.keyboard.press("m");
  expect((await state(page)).muted).toBe(true);
  await page.keyboard.press("r");
  expect((await state(page)).loop).toMatchObject({ what: "clip" });
});

test("the edges of a clip show the frames that the export has", async ({ page }) => {
  await open(page, [files.long()]);
  // The file has 30 frames a second. The clip shows its frames 20 to 59, though it is written a little too early.
  const project = await saved(page);
  Object.assign(project.outputs[0].clips[0], { in_sec: 0.666, out_sec: 2 });
  await page.request.put(`/api/projects/${project.id}`, { data: { base_revision: project.revision, project } });
  await page.reload();
  await page.getByTestId("editor").waitFor();
  const frame = () => page.evaluate(() => {
    const { player } = (window as any).cutstormPlayer;
    const { el } = player.decks[player.front];
    return el.seeking ? -1 : Math.floor(el.currentTime * 30 + 1e-3);
  });
  await seek(page, 0);
  await expect.poll(frame).toBe(20);
  await seek(page, 40 / 30);
  await expect.poll(frame).toBe(59);
  await seek(page, 0.9);
  await page.getByTestId("play").click();
  await expect.poll(async () => (await state(page)).playing).toBe(false);
  await expect.poll(frame).toBe(59);
});
