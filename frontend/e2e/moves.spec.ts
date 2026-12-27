/** Moves of the frame, and inserts that come and go. */
import type { Page } from "@playwright/test";
import { closePanel, drag, expect, exportAll, files, isPhone, panel, saved, start, test } from "./helpers";
import { execFileSync } from "node:child_process";

const seek = (page: Page, t: number) => page.evaluate((to) => {
  const { player } = (window as any).cutstormPlayer;
  player.pause();
  player.seek(to);
}, t);
const out = async (page: Page) => (await saved(page)).outputs[0];

/** Where an element is seen, in parts of the frame: left, top, width, height. */
const placeOf = (page: Page, what: string) => page.evaluate((s) => {
  const [r, f] = [document.querySelector(s)!, document.querySelector(".stage")!].map((e) => e.getBoundingClientRect());
  return [(r.left - f.left) / f.width, (r.top - f.top) / f.height, r.width / f.width, r.height / f.height];
}, what);
/** The width of the picture, in frames. */
const wide = async (page: Page) => (await page.evaluate(() => {
  const f = document.querySelector(".stage")!.getBoundingClientRect();
  return Math.max(...[...document.querySelectorAll<HTMLElement>(".picture video")].filter((v) => getComputedStyle(v).visibility !== "hidden" && getComputedStyle(v).opacity !== "0")
    .map((v) => v.getBoundingClientRect().width / f.width));
}));

test("the frame moves on a word, and the move goes with the word", async ({ page }) => {
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "frame");
  const base = await wide(page);
  await seek(page, 5.9);
  await page.getByTestId("move-punch").click();
  await expect(page.getByTestId("move-chosen")).toBeVisible();
  let o = await out(page);
  const [move] = o.clips[0].moves;
  expect(move.at).toBeCloseTo(6);
  expect(move.frame.zoom).toBeCloseTo(1.4);
  // It is seen where it arrives, and a change of the zoom is a change of the move.
  await expect.poll(() => wide(page)).toBeCloseTo(base * 1.4, 1);
  await page.getByTestId("frame-zoom").fill("2");
  await expect.poll(() => wide(page)).toBeCloseTo(base * 2, 1);
  o = await out(page);
  expect(o.clips[0].moves[0].frame.zoom).toBe(2);
  expect(o.clips[0].frame).toBeNull();
  // Before it, on the way and after it.
  await seek(page, 5.5);
  await expect.poll(() => wide(page)).toBeCloseTo(base, 2);
  await seek(page, 6.225);
  await expect.poll(() => wide(page)).toBeCloseTo(base * 1.5, 1);
  await seek(page, 9);
  await expect.poll(() => wide(page)).toBeCloseTo(base * 2, 1);
  // A slow push from there to the end, and back again.
  await seek(page, 11);
  await page.getByTestId("move-push").click();
  await expect.poll(() => page.evaluate(() => (window as any).cutstormPlayer.usePlayer.getState().time)).toBeGreaterThan(23);
  await seek(page, 16);
  await page.getByTestId("move-back").click();
  await expect(page.getByTestId("move-item")).toHaveCount(3);
  await expect.poll(() => wide(page)).toBeCloseTo(base, 2);
  o = await out(page);
  expect(o.clips[0].moves.map((m: any) => m.duration)).toEqual([0.45, "next", 0.45]);
  await seek(page, 13.5);
  await expect.poll(() => wide(page)).toBeCloseTo(base * 2.06, 1);
  // A cut in the middle of the push is not seen.
  await closePanel(page);
  await seek(page, 13);
  const at = await wide(page);
  await page.getByTestId("tool-split").click();
  o = await out(page);
  expect(o.clips).toHaveLength(2);
  await seek(page, 13.02);
  await expect.poll(() => wide(page)).toBeCloseTo(at, 2);
  // A phone shows a few seconds of the strip at a time.
  if (!isPhone(page)) await expect(page.getByTestId("move-bar")).toHaveCount(3);
});

test("the picture is dragged at the end of a move, and undo takes one step", async ({ page }) => {
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "frame");
  await page.getByTestId("move-punch").click();
  await expect(page.getByTestId("move-chosen")).toBeVisible();
  if (isPhone(page)) await page.getByTestId("panel").evaluate((e) => e.scrollTo(0, 0));
  await drag(page, page.getByTestId("mover"), 60, 0);
  let o = await out(page);
  expect(o.clips[0].moves[0].frame.x).toBeLessThan(49);
  await page.getByTestId("undo").first().click();
  o = await out(page);
  expect(o.clips[0].moves[0].frame.x).toBe(50);
  await page.getByTestId("move-remove").click();
  o = await out(page);
  expect(o.clips[0].moves).toEqual([]);
});

test("a move goes to the same word of another take", async ({ page }) => {
  const [red, , blue] = files.small();
  await start(page, [red, blue]);
  const p = await saved(page);
  const say = (i: number, at: number, said: string[]) => {
    const words = said.map((text, k) => ({ text, start: at + k * 0.4, end: at + k * 0.4 + 0.3 }));
    return page.request.put(`/api/media/${p.sources[i].media_id}/transcript`, { data: { segments: [{ start: at, end: words[3].end, text: said.join(" "), words }] } });
  };
  await say(0, 0.2, ["It", "was", "half", "second."]);
  await say(1, 2.2, ["It", "was", "second.", "Yes."]);
  const [a] = p.outputs[0].clips;
  const move = (id: string, at: number, zoom: number) => ({ id, at, duration: 0.3, curve: "smooth", check: false, frame: { mode: "fit", x: 50, y: 50, zoom } });
  p.outputs[0].clips = [{ ...a, in_sec: 0.15, out_sec: 1.8, moves: [move("early", 0, 1.5), move("same", 0.6, 2), move("gone", 1, 3)] }];
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await page.getByTestId("view-edit").click();
  await panel(page, "takes");
  await expect(page.getByTestId("take")).toHaveCount(2);
  await page.getByTestId("take").nth(1).click();
  const c = (await out(page)).clips[0];
  expect(c.media_id).toBe(p.sources[1].media_id);
  // What was over before the clip began is where it starts from.
  expect(c.frame.zoom).toBe(1.5);
  expect(c.moves.map((m: any) => [m.id, m.check])).toEqual([["same", false], ["gone", true]]);
  expect(c.moves[0].at).toBeCloseTo(2.6);
});

test("a move is dragged along the strip with its sound", async ({ page }) => {
  test.skip(isPhone(page), "a finger holds first, as with every other mark");
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "frame");
  await seek(page, 6);
  await page.getByTestId("move-punch").click();
  await page.getByTestId("move-sound").setInputFiles(files.whoosh());
  await expect(page.getByTestId("effect-volume")).toBeVisible();
  await drag(page, page.getByTestId("move-bar"), 150, 0);
  const o = await out(page);
  const [move] = o.clips[0].moves;
  expect(move.at).toBeGreaterThan(8);
  expect(o.effects[0].at.at).toBeCloseTo(move.at);
  // The chosen one goes with a key.
  await page.keyboard.press("Delete");
  expect((await out(page)).clips[0].moves).toEqual([]);
});

test("an insert flies in before its word and is exported as it is seen", async ({ page }) => {
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "inserts");
  await seek(page, 6);
  await page.getByTestId("add-insert").setInputFiles(files.picture());
  await expect(page.getByTestId("chosen")).toBeVisible();
  await page.getByTestId("insert-backdrop").uncheck();
  await page.getByTestId("insert-enter-fly").click();
  await page.getByTestId("insert-enter-side-left").click();
  await page.getByTestId("insert-leave-fade").click();
  const o = await out(page);
  expect(o.inserts[0]).toMatchObject({ enter: { kind: "fly", side: "left", duration: 0.4 }, leave: { kind: "fade" } });
  const image = '[data-testid="insert-shown"] img';
  await seek(page, 6.5);
  await expect(page.locator(image)).toBeVisible();
  const rest = await placeOf(page, image);
  await seek(page, 5.71);
  await expect.poll(async () => (await placeOf(page, image))[0]).toBeLessThan(rest[0] - 0.05);
  const flying = await placeOf(page, image);
  await seek(page, 10.21);
  await expect.poll(() => page.locator(image).evaluate((e) => Number(getComputedStyle(e).opacity))).toBeLessThan(0.7);
  await seek(page, 5.5);
  await expect(page.getByTestId("insert-shown")).toHaveCount(0);
  const [file] = await exportAll(page);
  // The right edge of the blue picture, a third of the way down the frame.
  const raw = execFileSync("ffmpeg", ["-v", "error", "-ss", "5.7", "-i", file, "-frames:v", "1", "-vf", "scale=1000:9,crop=1000:1:0:3,format=rgb24", "-f", "rawvideo", "-"]);
  let edge = Math.round((flying[0] + flying[2]) * 1000) - 60;
  expect(raw[edge * 3 + 2]).toBeGreaterThan(150);
  while (edge < 1000 && raw[edge * 3 + 2] > 150 && raw[edge * 3] < 90 && raw[edge * 3 + 1] < 90) edge++;
  expect(Math.abs(edge / 1000 - (flying[0] + flying[2]))).toBeLessThan(0.02);
});
