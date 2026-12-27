/** Pictures, videos and sounds over the clips stay on their words. */
import type { Page } from "@playwright/test";
import { closePanel, colourAt, drag, expect, exportAll, files, isPhone, panel, saved, start, test } from "./helpers";

const seek = (page: Page, t: number) => page.evaluate((to) => {
  const { player } = (window as any).cutstormPlayer;
  player.pause();
  player.seek(to);
}, t);
const out = async (page: Page) => (await saved(page)).outputs[0];

/** A long video with words, and a picture on the second sentence, which starts at 6. */
async function withPicture(page: Page) {
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "inserts");
  await seek(page, 5.9);
  await page.getByTestId("add-insert").setInputFiles(files.picture());
  await expect(page.getByTestId("chosen")).toBeVisible();
  const o = await out(page);
  expect(o.inserts).toHaveLength(1);
  expect(o.inserts[0].start.at).toBeCloseTo(6);
  expect(o.inserts[0].end.at).toBeCloseTo(10);
  await expect(page.getByTestId("insert-shown")).toBeVisible();
  return o;
}

test("a picture stays on its words while the clips are cut", async ({ page }) => {
  const before = await withPicture(page);
  await closePanel(page);
  await seek(page, 8);
  await page.getByTestId("tool-split").click();
  let o = await out(page);
  expect(o.clips).toHaveLength(2);
  expect(o.inserts[0].start).toEqual(before.inserts[0].start);
  expect(o.inserts[0].end).toMatchObject({ clip: o.clips[1].id, at: before.inserts[0].end.at });
  // What comes before it goes: the picture comes earlier, on the same words.
  await seek(page, 5);
  await page.getByTestId("trim-in-here").click();
  o = await out(page);
  expect(o.inserts[0].start.at).toBeCloseTo(6);
  const shown = () => page.getByTestId("insert-shown").count();
  await seek(page, 0.9);
  await expect.poll(shown).toBe(0);
  await seek(page, 1.1);
  await expect.poll(shown).toBe(1);
  await seek(page, 4.95);
  await expect.poll(shown).toBe(1);
  await seek(page, 5.1);
  await expect.poll(shown).toBe(0);
  const [file] = await exportAll(page);
  expect(colourAt(file, 1.1)).toBe("blue");
  expect(colourAt(file, 4.9)).toBe("blue");
  // Without its first clip the rest of the picture stays on the second.
  await page.getByTestId("view-edit").click();
  await seek(page, 1);
  await page.getByTestId("tool-delete").click();
  o = await out(page);
  expect(o.clips).toHaveLength(1);
  expect(o.inserts[0].start).toMatchObject({ clip: o.clips[0].id, at: o.clips[0].in_sec });
  await page.getByTestId("undo").click();
  expect((await out(page)).inserts[0].start.at).toBeCloseTo(6);
});

test("an insert is moved and pulled on the strip, and its sound goes along", async ({ page }) => {
  await withPicture(page);
  await page.getByTestId("add-effect").setInputFiles(files.whoosh());
  await expect(page.getByTestId("effect-mark")).toHaveCount(1);
  let o = await out(page);
  expect(o.effects[0].at).toEqual(o.inserts[0].start);
  expect(o.effects[0].lead).toBeCloseTo(0.3, 1);
  await closePanel(page);
  await page.getByTestId("insert-bar").click();
  await expect(page.getByTestId("insert-in")).toHaveCount(1);
  await drag(page, page.getByTestId("insert-in"), 30, 0);
  o = await out(page);
  expect(o.inserts[0].start.at).toBeGreaterThan(6.2);
  expect(o.effects[0].at).toEqual(o.inserts[0].start);
  await page.getByTestId("undo").click();
  if (!isPhone(page)) {
    await drag(page, page.getByTestId("insert-bar"), 200, 0);
    o = await out(page);
    const [a, b] = [o.inserts[0].start.at, o.inserts[0].end.at];
    expect(a).toBeGreaterThan(8);
    expect(b - a).toBeCloseTo(4, 0);
    expect(o.effects[0].at.at).toBe(a);
    await page.getByTestId("undo").click();
    expect((await out(page)).inserts[0].start.at).toBeCloseTo(6);
  }
  // Delete means the insert now, not the clip. The sound is a thing of its own.
  await expect(page.getByTestId("insert-in")).toHaveCount(1);
  await page.getByTestId("tool-delete").click();
  o = await out(page);
  expect([o.clips.length, o.inserts.length, o.effects.length]).toEqual([1, 0, 1]);
});

test("a new take takes the inserts to the same words", async ({ page }) => {
  const [red, , blue] = files.small();
  await start(page, [red, blue]);
  let p = await saved(page);
  const say = (i: number, ...lines: [number, string[]][]) => page.request.put(`/api/media/${p.sources[i].media_id}/transcript`, {
    data: {
      segments: lines.map(([at, said]) => {
        const words = said.map((text, k) => ({ text, start: at + k * 0.4, end: at + k * 0.4 + 0.3 }));
        return { start: at, end: words[words.length - 1].end, text: said.join(" "), words };
      }),
    },
  });
  await say(0, [0.2, ["It", "was", "half", "second."]]);
  await say(1, [0.4, ["It", "was", "half", "second."]], [2.2, ["It", "was", "second."]]);
  const clip = p.outputs[0].clips[0].id;
  const pin = (at: number) => ({ clip, at });
  const media_id = (await (await page.request.post("/api/pictures", { multipart: { file: { name: "p.png", mimeType: "image/png", buffer: (await import("node:fs")).readFileSync(files.picture()) } } })).json()).id;
  p.outputs[0].clips = [p.outputs[0].clips[0]];
  // On "was" until the end of "second.", and one on "half".
  p.outputs[0].inserts = [{ id: "one", media_id, start: pin(0.6), end: pin(1.7) }, { id: "two", media_id, start: pin(1), end: 0.2 }];
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await page.getByTestId("view-edit").click();
  await panel(page, "takes");
  await expect(page.getByTestId("take")).toHaveCount(3);
  await page.getByTestId("take").nth(1).click();
  let o = await out(page);
  expect(o.inserts.map((x: any) => [x.start.at, x.end.at ?? x.end, x.check])).toEqual([[0.8, 1.9, false], [1.2, 0.2, false]]);
  await page.getByTestId("take").nth(2).click();
  o = await out(page);
  expect(o.inserts[0].start.at).toBeCloseTo(2.6);
  expect(o.inserts.map((x: any) => x.check)).toEqual([false, true]);
  expect(o.inserts[1].start.at).toBeGreaterThan(2.85);
  expect(o.inserts[1].start.at).toBeLessThan(3.45);
  await panel(page, "inserts");
  await page.getByTestId("item").nth(1).click();
  await page.getByTestId("check-done").click();
  expect((await out(page)).inserts[1].check).toBe(false);
});

test("a video over the clips keeps time, and a sound effect is heard on its moment", async ({ page }) => {
  await start(page, files.long(), true);
  await page.getByTestId("view-edit").click();
  await panel(page, "inserts");
  await seek(page, 1);
  await page.getByTestId("add-insert").setInputFiles(files.small()[1]);
  await expect(page.getByTestId("insert-volume")).toBeVisible();
  await page.getByTestId("add-effect").setInputFiles(files.whoosh());
  await expect(page.getByTestId("effect-volume")).toBeVisible();
  await seek(page, 0.2);
  await closePanel(page);
  // What reaches the loudspeakers, and when.
  await page.evaluate(() => {
    const began = AudioBufferSourceNode.prototype.start;
    (window as any).began = [];
    AudioBufferSourceNode.prototype.start = function (when = 0, offset = 0, long = 0) {
      const { player } = (window as any).cutstormPlayer;
      (window as any).began.push([when - player.mixer.zero / 48000, offset, long]);
      return began.call(this, when, offset, long);
    };
  });
  await page.getByTestId("play").click();
  await expect.poll(() => page.evaluate(() => (window as any).cutstormPlayer.usePlayer.getState().time)).toBeGreaterThan(2.2);
  const [time, at, began] = await page.evaluate(() => {
    const v = document.querySelector<HTMLVideoElement>('[data-testid="insert-shown"] video')!;
    return [(window as any).cutstormPlayer.usePlayer.getState().time, v.currentTime, (window as any).began];
  });
  expect(Math.abs(time - 1 - at)).toBeLessThan(0.2);
  // The sound of the clips comes in long pieces, the effect is a short one.
  const effect = began.filter((x: number[]) => x[2] < 1.5 && x[1] === 0);
  expect(effect).toHaveLength(1);
  expect(effect[0][0]).toBeCloseTo(0.7, 1);
  await page.getByTestId("play").click();
  const now = () => page.evaluate(() => document.querySelector<HTMLVideoElement>('[data-testid="insert-shown"] video')!.paused);
  await expect.poll(now).toBe(true);
});

test("an insert is made small and dragged into a corner", async ({ page }) => {
  await withPicture(page);
  await page.getByTestId("insert-backdrop").uncheck();
  await page.getByTestId("insert-size").fill("0.4");
  if (isPhone(page)) await page.getByTestId("panel").evaluate((e) => e.scrollTo(0, 0));
  await drag(page, page.locator(".insert-frame"), 2000, -2000).catch(() => {});
  const o = await out(page);
  expect(o.inserts[0]).toMatchObject({ backdrop: false, size: 0.4, x: 100, y: 0 });
  const [frame, stage] = await page.evaluate(() => [".insert-frame", ".stage"].map((s) => {
    const r = document.querySelector(s)!.getBoundingClientRect();
    return [r.right, r.top];
  }));
  expect(Math.abs(frame[0] - stage[0]) + Math.abs(frame[1] - stage[1])).toBeLessThan(2);
});
