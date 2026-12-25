import type { Page } from "@playwright/test";
import { closePanel, colourAt, expect, exportAll, files, panel, probe, saved, start, test } from "./helpers";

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
  await expect.poll(async () => (await now()).time).toBeGreaterThan(0.2);
  const { time, at } = await now();
  expect(at - time).toBeCloseTo(0.25, 1);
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
    const { el } = [...player.sounds.values()][0];
    return [deck.currentTime, el.currentTime, deck.muted];
  });
  expect(muted).toBe(true);
  expect(Math.abs(sound - picture - source.linked_tracks[0].offset)).toBeLessThan(0.12);
  await page.getByTestId("play").click();

  await panel(page, "sound");
  await page.getByTestId("track-start").fill("-1.2");
  await page.getByTestId("track-start").blur();
  expect((await saved(page)).sources[0].linked_tracks[0].offset).toBeCloseTo(1.2);
  await page.getByTestId("track-remove").click();
  expect((await saved(page)).sources[0]).toMatchObject({ volume: 1, linked_tracks: [] });
});
