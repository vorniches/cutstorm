import type { Page } from "@playwright/test";
import { colourAt, expect, exportAll, isPhone, panel, probe, saved, test } from "./helpers";
import { newId } from "../src/project/types";

/** One colour all over, and a word per second. A length of 7 is refused. */
const PAGE = `<!doctype html><html><body style="margin:0"><canvas></canvas><script type="module">
const canvas = document.querySelector("canvas"), g = canvas.getContext("2d");
let values;
window.clip = {
  canvas,
  settings: [
    { id: "colour", type: "choice", label: "Colour", options: ["red", "lime", "blue"], value: "red" },
    { id: "length", type: "number", label: "Length", min: 1, max: 8, step: 1, value: 2 },
    { id: "line", type: "text", label: "Line", value: "One two." },
  ],
  async open(v) {
    if (v.length === 7) throw new Error("Seven is too long.");
    values = v;
    return { duration: v.length, words: v.line.split(" ").map((text, i) => ({ text, start: i * 0.4, end: i * 0.4 + 0.3 })) };
  },
  async draw(t) {
    canvas.width = innerWidth; canvas.height = innerHeight;
    g.fillStyle = values.colour; g.fillRect(0, 0, canvas.width, canvas.height);
  },
};
</script></body></html>`;

async function open(page: Page): Promise<void> {
  const media = async (id: string) => (await page.request.get(`/api/media/${id}`)).json();
  const { id: live } = await (await page.request.post("/api/live", { data: { name: "host", page: PAGE } })).json();
  await expect.poll(async () => (await media(live)).status, { timeout: 40_000 }).toBe("done");
  const { id: pause } = await (await page.request.post("/api/live", { data: { name: "pause", duration: 1 } })).json();
  const [id, output] = [newId(), newId()];
  const clip = (name: string, media_id: string, out_sec: number) => ({ id: name, media_id, in_sec: 0, out_sec });
  const r = await page.request.put(`/api/projects/${id}`, { data: { base_revision: 0, project: {
    id, name: "live", sources: [{ media_id: live }, { media_id: pause }],
    outputs: [{ id: output, clips: [clip("a", live, 2), clip("b", pause, 1)], canvas: { preset: "16:9", bg_color: "#000000" }, watermark: false }],
  } } });
  expect(r.ok()).toBe(true);
  await page.goto(`/?project=${id}&view=edit`);
  await panel(page, "settings");
}

const first = async (page: Page) => (await saved(page)).outputs[0].clips[0];
const drawn = (page: Page) => expect(page.getByTestId("redraw")).toHaveCount(0, { timeout: 40_000 });

/** What is seen in the upper part of the video, away from the captions. */
async function seen(page: Page): Promise<number[]> {
  const r = (await page.locator(".stage").boundingBox())!;
  const shot = await page.screenshot({ clip: { x: r.x + r.width / 2, y: r.y + r.height / 4, width: 4, height: 4 } });
  return page.evaluate(async (data) => {
    const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const g = new OffscreenCanvas(4, 4).getContext("2d")!;
    g.drawImage(image, 0, 0);
    return [...g.getImageData(1, 1, 1, 1).data].slice(0, 3);
  }, shot.toString("base64"));
}
const strongest = async (page: Page) => (await seen(page)).reduce((best, v, i, all) => (v > all[best] ? i : best), 0);

test("a setting is seen at once, drawn, undone and exported", async ({ page }) => {
  await open(page);
  const before = await first(page);
  expect(await page.evaluate(() => [document.body.scrollLeft, document.querySelector(".editor")!.getBoundingClientRect().left])).toEqual([0, 0]);
  await expect.poll(() => strongest(page)).toBe(0);
  await page.getByTestId("setting-colour-blue").click();
  if (!isPhone(page)) {
    await expect(page.getByTestId("live-frame")).toHaveAttribute("data-shown", "true");
    await expect.poll(() => strongest(page), { timeout: 2000 }).toBe(2);
    expect((await page.evaluate(() => (window as any).cutstorm.useEditor.getState().project.outputs[0].clips[0].media_id))).toBe(before.media_id);
  }
  await drawn(page);
  await expect.poll(() => strongest(page)).toBe(2);
  const after = await first(page);
  expect(after).toMatchObject({ id: "a", in_sec: 0, out_sec: 2 });
  expect(after.media_id).not.toBe(before.media_id);
  expect((await saved(page)).sources).toHaveLength(2);

  await page.getByTestId("undo").click();
  expect((await first(page)).media_id).toBe(before.media_id);
  await expect.poll(() => strongest(page)).toBe(0);
  await page.getByTestId("redo").click();
  await expect.poll(() => strongest(page)).toBe(2);
  expect((await first(page)).media_id).toBe(after.media_id);

  if (isPhone(page)) await page.getByTestId("close-panel").click();
  const [out] = await exportAll(page);
  expect(probe(out)).toMatchObject({ width: 1920, height: 1080 });
  expect(probe(out).duration).toBeCloseTo(3, 1);
  expect(colourAt(out, 1)).toBe("blue");
});

test("a longer page makes the clip longer, and a refused value is told", async ({ page }) => {
  await open(page);
  await page.getByTestId("setting-line").fill("One two three four.");
  await page.getByTestId("setting-length").fill("4");
  await drawn(page);
  expect((await first(page)).out_sec).toBeCloseTo(4);
  const { sources } = await saved(page);
  const words = (await (await page.request.get(`/api/media/${sources[0].media_id}`)).json()).segments[0].text;
  expect(words).toBe("One two three four.");

  await page.getByTestId("setting-length").fill("7");
  await expect(page.getByTestId("redraw")).toContainText("Seven is too long.", { timeout: 40_000 });
  await page.getByTestId("redraw-cancel").click();
  await expect(page.getByTestId("setting-length")).toHaveValue("4");
  expect((await first(page)).out_sec).toBeCloseTo(4);
});

test("a change survives leaving the page before it is drawn", async ({ page }) => {
  await open(page);
  await page.getByTestId("setting-colour-lime").click();
  await page.reload();
  await panel(page, "settings");
  await drawn(page);
  await expect(page.getByTestId("setting-colour-lime")).toHaveAttribute("aria-checked", "true");
  await expect.poll(() => strongest(page)).toBe(1);
});

test("the page is not over the video while it plays", async ({ page }) => {
  test.skip(isPhone(page), "a phone shows the file only");
  await open(page);
  await expect(page.getByTestId("live-frame")).toHaveAttribute("data-shown", "true");
  await page.getByTestId("play").click();
  await expect(page.getByTestId("live-frame")).toHaveAttribute("data-shown", "false");
  await page.getByTestId("play").click();
  await expect(page.getByTestId("live-frame")).toHaveAttribute("data-shown", "true");
});

test("all tabs fit the panel", async ({ page }) => {
  test.skip(isPhone(page), "a phone has no tabs");
  await open(page);
  const [needs, has] = await page.locator(".tabs").evaluate((e) => [e.scrollWidth, e.clientWidth]);
  expect(needs).toBeLessThanOrEqual(has);
});

test("a new line takes the inserts of the clip to the same words", async ({ page }) => {
  await open(page);
  const p = await saved(page);
  p.outputs[0].inserts = [{ id: "i", media_id: p.sources[1].media_id, start: { clip: "a", at: 0.4 }, end: { clip: "a", at: 0.7 } }];
  expect((await page.request.put(`/api/projects/${p.id}`, { data: { base_revision: p.revision, project: p } })).ok()).toBe(true);
  await page.reload();
  await panel(page, "settings");
  await page.getByTestId("setting-line").fill("Now, one two.");
  await expect(page.getByTestId("redraw")).toHaveCount(1);
  await drawn(page);
  expect((await saved(page)).outputs[0].inserts[0]).toMatchObject({ start: { clip: "a", at: 0.8 }, end: { clip: "a", at: 1.1 }, check: false });
});
