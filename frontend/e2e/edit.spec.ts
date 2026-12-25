import type { Page } from "@playwright/test";
import { closePanel, drag, expect, exportAll, files, panel, probe, saved, start, test, time, transcript } from "./helpers";

async function edit(page: Page, words = true) {
  await start(page, files.long(), words);
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("clip")).toHaveCount(1);
}

test("split, delete, undo", async ({ page }) => {
  await edit(page);
  await page.getByTestId("play").click();
  await expect.poll(async () => (await time(page))[0]).toBeGreaterThan(1);
  await page.getByTestId("play").click();
  await page.getByTestId("tool-split").click();
  await expect(page.getByTestId("clip")).toHaveCount(2);
  await page.getByTestId("tool-delete").click();
  await expect(page.getByTestId("clip")).toHaveCount(1);
  await page.getByTestId("undo").click();
  await expect(page.getByTestId("clip")).toHaveCount(2);
  await page.getByTestId("undo").click();
  await expect(page.getByTestId("clip")).toHaveCount(1);
  await page.getByTestId("redo").click();
  await expect(page.getByTestId("clip")).toHaveCount(2);
  await page.reload();
  await expect(page.getByTestId("clip")).toHaveCount(2);
});

test("words are corrected in place", async ({ page }) => {
  await edit(page);
  await panel(page, "words");
  await expect(page.getByTestId("sentence")).toHaveCount(4);
  const second = page.getByTestId("sentence").nth(1);
  await second.locator("textarea").fill("The second is better.");
  await second.locator("textarea").press("Enter");
  const p = await saved(page);
  const words = async () => (await (await page.request.get(`/api/media/${p.sources[0].media_id}`)).json()).segments;
  expect((await words())[1].text).toBe("The second is better.");
  await second.locator(".when").click();
  await page.getByTestId("segment-end").fill("9.5");
  await page.getByTestId("segment-end").blur();
  await expect.poll(async () => (await words())[1].end).toBeCloseTo(9.5);
  await page.getByTestId("delete-segment").click();
  await expect(page.getByTestId("sentence")).toHaveCount(3);
  await page.getByTestId("undo").click();
  await expect(page.getByTestId("sentence")).toHaveCount(4);
});

test("captions: look, place, size", async ({ page }) => {
  await edit(page);
  await panel(page, "captions");
  await page.getByTestId("look-Paper").click();
  await page.getByTestId("mode-word").click();
  const before = (await saved(page)).outputs[0].captions;
  expect(before.style).toMatchObject({ mode: "word", bg_color: "#FFFFFF", bg_fit: true });
  await drag(page, page.getByTestId("subtitle-overlay"), 0, -40);
  await drag(page, page.getByTestId("overlay-handle-br"), -30, 0);
  const after = (await saved(page)).outputs[0].captions;
  expect(after.position.y_pct).toBeLessThan(before.position.y_pct);
  expect(after.size.w_pct).toBeLessThan(before.size.w_pct);
  await page.getByTestId("undo").click();
  expect((await saved(page)).outputs[0].captions.size).toEqual(before.size);
});

test("frame: shapes, moving the picture, cropping", async ({ page }) => {
  await edit(page);
  await panel(page, "frame");
  await page.getByTestId("canvas-preset-9:16").click();
  await expect(page.locator(".stage")).toHaveAttribute("data-target", "1080x1920");
  await drag(page, page.getByTestId("mover"), 50, 0);
  expect((await saved(page)).outputs[0].clips[0].frame.x).toBeLessThan(50);
  await page.getByTestId("frame-mode-fit").click();
  expect((await saved(page)).outputs[0].clips[0].frame.mode).toBe("fit");
  await page.getByTestId("canvas-preset-custom").click();
  await drag(page, page.getByTestId("crop-br"), -60, -30);
  const { canvas } = (await saved(page)).outputs[0];
  expect(canvas.mode).toBe("custom");
  const [file] = await exportAll(page);
  const made = probe(file);
  expect(Math.abs(made.width - (1280 * canvas.custom.w_pct) / 100)).toBeLessThanOrEqual(2);
  expect(Math.abs(made.height - (720 * canvas.custom.h_pct) / 100)).toBeLessThanOrEqual(2);
});

test("pauses are removed and the words stay", async ({ page }) => {
  await edit(page);
  await panel(page, "pauses");
  await expect(page.getByTestId("remove-pauses")).toContainText("Remove");
  await page.getByTestId("remove-pauses").click();
  await expect(page.getByTestId("clip")).toHaveCount(4);
  expect((await time(page))[1]).toBeLessThan(15);
  await panel(page, "words");
  await expect(page.getByTestId("sentence").locator("textarea").last()).toHaveValue(transcript[3].text);
});

test("music, and a clip that repeats until it ends", async ({ page }) => {
  await start(page, files.small()[0]);
  await page.getByTestId("view-edit").click();
  await panel(page, "sound");
  await page.getByTestId("add-track").setInputFiles(files.song());
  await expect(page.getByTestId("track")).toHaveCount(1);
  await page.getByTestId("loop-toggle").check();
  await expect.poll(async () => (await time(page))[1]).toBeCloseTo(9, 0);
  await closePanel(page);
  const [file] = await exportAll(page);
  expect(probe(file).duration).toBeCloseTo(9, 0);
});

test("sound without a picture", async ({ page }) => {
  await start(page, files.song());
  await page.getByTestId("view-edit").click();
  await expect(page.locator(".stage")).toHaveCSS("background-color", "rgb(0, 177, 64)");
  await expect(page.locator(".stage")).toHaveAttribute("data-target", "1080x1920");
});

test("keyboard", async ({ page }, info) => {
  test.skip(info.project.name !== "desktop", "phones have none");
  await edit(page);
  await page.keyboard.press("l");
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await time(page))[0]).toBeCloseTo(5, 0);
  await page.keyboard.press("s");
  await expect(page.getByTestId("clip")).toHaveCount(2);
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("clip")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByTestId("clip")).toHaveCount(2);
  // Typing is not a shortcut.
  await page.getByTestId("project-name").fill("sss kk");
  await expect(page.getByTestId("clip")).toHaveCount(2);
});
