import type { Page } from "@playwright/test";
import { closePanel, colourAt, drag, expect, exportAll, files, panel, probe, saved, start, test } from "./helpers";

/** Three words from `at` on. */
const reading = (at: number) => {
  const words = ["Half", "a", "second."].map((text, i) => ({ text, start: at + i * 0.4, end: at + i * 0.4 + 0.3 }));
  return { start: at, end: at + 1.1, text: "Half a second.", words };
};

/** Red says the line once, blue twice. Only red is in the video. */
async function recorded(page: Page) {
  const [red, , blue] = files.small();
  await start(page, [red, blue]);
  const p = await saved(page);
  const say = (i: number, ...at: number[]) => page.request.put(`/api/media/${p.sources[i].media_id}/transcript`, { data: { segments: at.map(reading) } });
  await say(0, 0.3);
  await say(1, 0.4, 2.4);
  await page.reload();
  await page.getByTestId("view-join").click();
  await page.getByTestId("tile").nth(1).click();
  await page.getByTestId("tile-delete").click();
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("clip")).toHaveCount(1);
  await panel(page, "takes");
  await expect(page.getByTestId("take")).toHaveCount(3);
  return p.sources.map((s: { media_id: string }) => s.media_id) as string[];
}

const only = async (page: Page) => (await saved(page)).outputs[0].clips[0];

test("another reading takes the place of the clip, and back", async ({ page }) => {
  const [red, blue] = await recorded(page);
  const before = await only(page);
  await expect(page.locator('[data-testid="take"][aria-pressed="true"]')).toContainText("red");
  await page.getByTestId("take").nth(2).click();
  await expect(page.locator('[data-testid="take"][aria-pressed="true"]')).toContainText("blue");
  await expect(page.getByTestId("take")).toHaveCount(3);
  const after = await only(page);
  expect(after).toMatchObject({ id: before.id, media_id: blue });
  expect(after.volume).not.toBe(before.volume); // joined clips are evened out, and so is a new take
  expect(after.in_sec).toBeCloseTo(2.25);
  expect(after.out_sec).toBeCloseTo(3.8);
  expect(after.takes.map((t: { media_id: string }) => t.media_id).sort()).toEqual([red, blue].sort());
  // Going back gives the edges it had, not the ones the words suggest.
  await page.getByTestId("take").nth(0).click();
  expect(await only(page)).toMatchObject({ media_id: red, in_sec: before.in_sec, out_sec: before.out_sec });
  await page.getByTestId("undo").click();
  expect((await only(page)).media_id).toBe(blue);
  await closePanel(page);
  const [out] = await exportAll(page);
  expect(colourAt(out, 0.5)).toBe("blue");
  expect(probe(out).duration).toBeCloseTo(1.55, 1);
});

test("a chosen take plays", async ({ page }) => {
  await recorded(page);
  await page.getByTestId("take").nth(1).click();
  const now = () => page.evaluate(() => {
    const { player, usePlayer } = (window as any).cutstormPlayer;
    return { time: usePlayer.getState().time, at: player.decks[player.front].el.currentTime };
  });
  await expect.poll(async () => (await now()).time).toBeGreaterThan(0.6);
  const { time, at } = await now();
  // The first start is a guess of how long the browser takes to begin.
  expect(Math.abs(at - time - 0.25)).toBeLessThan(0.09);
});

test("a separate microphone is put in time and replaces the camera", async ({ page }) => {
  await start(page, files.camera());
  await page.getByTestId("view-edit").click();
  await panel(page, "sound");
  await page.getByTestId("add-microphone").setInputFiles(files.microphone());
  await expect(page.getByTestId("track")).toHaveCount(1);
  const source = (await saved(page)).sources[0];
  expect(source.volume).toBe(0);
  expect(source.linked_tracks[0].offset).toBeCloseTo(1.5, 1);
  await expect(page.getByTestId("camera-sound")).not.toBeChecked();
  await closePanel(page);
  await page.getByTestId("play").click();
  await page.waitForTimeout(3500);
  const [picture, sound, muted] = await page.evaluate(() => {
    const { player } = (window as any).cutstormPlayer;
    const deck = player.decks[player.front].el;
    const [lane] = player.mixer.lanes.filter((l: any) => l.volume);
    return [deck.currentTime, lane.from + player.mixer.time() - lane.start, deck.muted];
  });
  expect(muted).toBe(true);
  expect(Math.abs(sound - picture - source.linked_tracks[0].offset)).toBeLessThan(0.08);
  await page.getByTestId("play").click();

  await panel(page, "sound");
  await page.getByTestId("track-start").fill("-1.2");
  await page.getByTestId("track-start").blur();
  expect((await saved(page)).sources[0].linked_tracks[0].offset).toBeCloseTo(1.2);
  await page.getByTestId("track-remove").click();
  expect((await saved(page)).sources[0]).toMatchObject({ volume: 1, linked_tracks: [] });
});

test("a guessed place is shown, and going back puts everything where it was", async ({ page }) => {
  await recorded(page);
  const p = await saved(page);
  const [red, blue] = p.sources.map((s: { media_id: string }) => s.media_id);
  // Blue leaves out the word a move and an insert are on, and says the rest later.
  const words = [["Half", 0.4], ["second", 1.6], ["is", 2], ["plenty.", 2.4]].map(([text, at]) => ({ text, start: at, end: Number(at) + 0.3 }));
  const own = [["Half", 0.3], ["a", 0.7], ["second", 1.1], ["is", 1.4], ["plenty.", 1.7]].map(([text, at]) => ({ text, start: at, end: Number(at) + 0.25 }));
  for (const [id, w] of [[red, own], [blue, words]] as const)
    await page.request.put(`/api/media/${id}/transcript`, { data: { segments: [{ start: w[0].start, end: w[w.length - 1].end, text: "x", words: w }] } });
  const clip = p.outputs[0].clips[0];
  clip.moves = [
    { id: "m0", at: clip.in_sec, duration: "next", curve: "smooth", frame: { mode: "fill", x: 50, y: 50, zoom: 1.2 } },
    { id: "m1", at: 0.7, duration: 0.2, curve: "smooth", frame: { mode: "fill", x: 50, y: 50, zoom: 1.5 } },
  ];
  p.outputs[0].inserts = [{ id: "i", media_id: blue, start: { clip: clip.id, at: 0.7 }, end: { clip: clip.id, at: 1.4 } }];
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await panel(page, "takes");
  await expect(page.getByTestId("take")).toHaveCount(2);
  await page.getByTestId("take").nth(1).click();
  await expect(page.locator('[data-testid="take"][aria-pressed="true"]')).toContainText("blue");
  const there = (await saved(page)).outputs[0];
  // A move at the very start stays there, and nobody has to look at it.
  expect(there.clips[0].moves[0]).toMatchObject({ at: there.clips[0].in_sec, check: false });
  expect(there.clips[0].moves[1]).toMatchObject({ check: true, was: { media_id: red, at: 0.7 } });
  expect(there.inserts[0]).toMatchObject({ check: true, start: { was: { media_id: red, at: 0.7 } }, end: { at: 2, was: null } });
  await page.getByTestId("take").nth(0).click();
  await expect(page.locator('[data-testid="take"][aria-pressed="true"]')).toContainText("red");
  const back = (await saved(page)).outputs[0];
  expect(back.clips[0].moves.map((m: any) => [m.at, m.check, m.was])).toEqual([[clip.in_sec, false, null], [0.7, false, null]]);
  expect(back.inserts[0]).toMatchObject({ check: false, start: { at: 0.7, was: null }, end: { at: 1.4, was: null } });
});

test("the text of a clip finds takes and corrects what was heard", async ({ page }) => {
  const [, blue] = await recorded(page);
  const say = (at: number, line: string) => {
    const words = line.split(" ").map((text, i) => ({ text, start: at + i * 0.3, end: at + i * 0.3 + 0.25 }));
    return { start: at, end: words[words.length - 1].end, text: line, words };
  };
  await page.request.put(`/api/media/${blue}/transcript`, { data: { segments: [say(0.4, "Then Zhetan helps the old project.")] } });
  await page.reload();
  await panel(page, "takes");
  await expect(page.getByTestId("take")).toHaveCount(1);
  await page.getByText("What should be said", { exact: true }).click();
  await page.getByTestId("line").fill("Then Jia Tan helps the old project.");
  await page.getByTestId("line").blur();
  await expect(page.getByTestId("take")).toHaveCount(2);
  await page.getByTestId("take").nth(1).click();
  await expect(page.locator('[data-testid="take"][aria-pressed="true"]')).toContainText("blue");
  const p = await saved(page);
  expect(p.outputs[0].clips[0]).toMatchObject({ media_id: blue, line: "Then Jia Tan helps the old project." });
  const heard = async () => (await (await page.request.get(`/api/media/${blue}`)).json()).segments[0].text;
  expect(await heard()).toBe("Then Jia Tan helps the old project.");
  await page.getByTestId("undo").click();
  await page.waitForTimeout(1300);
  expect(await heard()).toBe("Then Zhetan helps the old project.");
  expect((await only(page)).media_id).not.toBe(blue);
});

test("a recording is fitted to the frame, once for all that is cut from it", async ({ page }) => {
  const [red] = await recorded(page);
  await page.getByTestId("open-fit").click();
  await expect(page.getByTestId("panel")).toHaveAttribute("data-panel", "fit");
  const { width } = (await page.getByTestId("fit-mover").boundingBox())!;
  await drag(page, page.getByTestId("fit-mover"), width / 5, 0);
  const fitOf = async () => (await saved(page)).sources.find((s: any) => s.media_id === red).fit;
  const moved = await fitOf();
  expect(moved.x).toBeGreaterThan(0.1);
  const seen = () => page.evaluate(() => {
    const { player } = (window as any).cutstormPlayer;
    const r = player.decks[player.front].el.getBoundingClientRect();
    const s = document.querySelector(".stage")!.getBoundingClientRect();
    return [(r.x + r.width / 2 - s.x) / s.width - 0.5, r.width / s.width];
  });
  const [x] = await seen();
  expect(x).toBeGreaterThan(0.1);
  await page.getByTestId("fit-cover").click();
  await expect(page.getByTestId("fit-cover")).toHaveCount(0);
  expect((await fitOf()).scale).toBeCloseTo(1 + 2 * moved.x, 1);
  await page.locator("label", { has: page.getByTestId("fit-own") }).click();
  await page.getByTestId("fit-reset").click();
  const p = await saved(page);
  expect(p.outputs[0].clips[0].fit).toMatchObject({ x: 0, y: 0, scale: 1 });
  expect((await fitOf()).x).toBeCloseTo(moved.x);
  expect((await seen())[0]).toBeCloseTo(0, 1);
});
