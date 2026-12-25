import { exportAll, drag, expect, files, isPhone, probe, saved, start, test, time, view } from "./helpers";

test("one long video becomes several shorts", async ({ page }) => {
  await start(page, files.long(), true);
  expect(await view(page)).toBe("cut");

  // Marked while it plays.
  await page.getByTestId("mark-button").click();
  await page.getByTestId("play").click();
  await expect.poll(async () => (await time(page))[0]).toBeGreaterThan(1.5);
  await page.getByTestId("mark-button").click();
  await expect(page.getByTestId("output")).toHaveCount(1);
  await page.getByTestId("play").click();

  // Picked by what is said.
  if (isPhone(page)) await page.getByTestId("open-words").click();
  await page.getByTestId("sentence").nth(1).click();
  await page.getByTestId("sentence").nth(2).click();
  await page.getByTestId("make-short").click();
  await expect(page.getByTestId("output")).toHaveCount(2);
  // The strip was hidden by the panel. It comes back where the player is.
  await page.waitForTimeout(500);
  expect((await time(page))[0]).toBeCloseTo(11, 0);
  let p = await saved(page);
  let clip = p.outputs[1].clips[0];
  expect(clip.in_sec).toBeCloseTo(6, 0);
  expect(clip.out_sec).toBeCloseTo(13.9, 0);
  expect(p.outputs[1].canvas.preset).toBe("9:16");

  // The end can be dragged, and that is one step of undo.
  if (isPhone(page)) await page.locator(".strip-scroll").evaluate((e) => (e.scrollLeft += 200));
  await expect(page.getByTestId("handle-out")).toBeInViewport();
  await drag(page, page.getByTestId("handle-out"), isPhone(page) ? 90 : 160, 0);
  p = await saved(page);
  expect(p.outputs[1].clips[0].out_sec).toBeGreaterThan(clip.out_sec + 1);
  await page.getByTestId("undo").click();
  p = await saved(page);
  expect(p.outputs[1].clips[0].out_sec).toBeCloseTo(clip.out_sec, 1);

  const out = await exportAll(page);
  expect(out).toHaveLength(2);
  const made = probe(out[1]);
  expect([made.width, made.height]).toEqual([1080, 1920]);
  expect(made.duration).toBeCloseTo(clip.out_sec - clip.in_sec, 1);
  const zip = await page.request.get((await page.getByTestId("save-all").getAttribute("href"))!);
  expect((await zip.body()).subarray(0, 2).toString()).toBe("PK");
});

test("a changed video is told from its last export", async ({ page }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await page.getByTestId("tool-split").waitFor();
  await exportAll(page);
  await page.goBack();
  await page.getByTestId("tool-copy").click();
  await page.getByTestId("go-export").click();
  await expect(page.getByTestId("export-row")).toContainText("changed since");
});

test("an export can be cancelled", async ({ page }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await page.getByTestId("tool-split").waitFor();
  await page.getByTestId("go-export").click();
  await page.getByTestId("export-button").click();
  await page.getByTestId("cancel-export").click();
  await expect(page.locator('[data-state="cancelled"]')).toHaveCount(1);
});
