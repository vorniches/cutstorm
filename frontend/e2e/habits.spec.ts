import { expect, files, isPhone, panel, closePanel, projectId, saved, start, test, watermark } from "./helpers";

test.afterEach(async ({ page }) => {
  // Other tests start from the usual settings.
  await page.request.put("/api/settings", { data: { export: { format: "mp4", gif_quality: "medium" }, look: null, pauses: {} } });
  await watermark(page, true);
});

test("one press exports one short, in the format chosen last time", async ({ page }) => {
  await start(page, files.long(), true);
  for (const n of [0, 2]) {
    if (isPhone(page)) await page.getByTestId("open-words").click();
    await page.getByTestId("sentence").nth(n).click();
    await page.getByTestId("make-short").click();
  }
  const rows = page.getByTestId("output");
  await expect(rows).toHaveCount(2);
  // They are called what is said in them, and can be renamed on the spot.
  await expect(rows.nth(0)).toContainText("Here is the first thing");
  await page.getByTestId("rename-output").fill("My secret");
  await page.getByTestId("rename-output").press("Enter");

  const download = isPhone(page) ? null : page.waitForEvent("download");
  await rows.nth(1).getByTestId("export-one").click();
  await expect(rows.nth(1).getByTestId("save-one")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("toast")).toContainText("My secret");
  if (download) expect((await download).suggestedFilename()).toBe("My secret.mp4");
  await expect(rows.nth(0).getByTestId("export-one")).toBeVisible();

  // Only what has no finished file is ticked, and the format is remembered.
  await page.getByTestId("go-export").click();
  await expect(page.getByTestId("export-row").locator("input:checked")).toHaveCount(1);
  await page.getByTestId("export-format-gif").click();
  await page.waitForTimeout(300);
  await page.goto("/");
  await start(page, files.small()[0]);
  await page.getByTestId("go-export").click();
  await expect(page.getByTestId("export-format-gif")).toHaveAttribute("aria-checked", "true");
});

test("new projects start with the look that was kept", async ({ page }) => {
  await start(page, files.long());
  const first = projectId(page);
  await page.getByTestId("view-edit").click();
  await panel(page, "frame");
  await page.getByTestId("canvas-preset-4:5").click();
  await closePanel(page);
  await panel(page, "captions");
  await page.getByTestId("look-Loud").click();
  await page.getByTestId("keep-look").click();
  await expect(page.getByTestId("keep-look")).toBeDisabled();
  await saved(page);

  await start(page, files.long());
  expect(projectId(page)).not.toBe(first);
  await page.getByTestId("mark-button").click();
  await page.getByTestId("play").click();
  await page.waitForTimeout(1500);
  await page.getByTestId("mark-button").click();
  const { outputs } = await saved(page);
  expect(outputs[0].canvas.preset).toBe("4:5");
  expect(outputs[0].captions.style.font_size).toBe(104);
});

test("a look into Edit does not decide the shape of the shorts", async ({ page }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await page.getByTestId("tool-split").waitFor();
  await page.getByTestId("view-cut").click();
  await page.getByTestId("mark-button").click();
  await page.getByTestId("play").click();
  await page.waitForTimeout(1500);
  await page.getByTestId("mark-button").click();
  const { outputs } = await saved(page);
  expect(outputs.map((o: any) => o.canvas.preset)).toEqual(["16:9", "9:16"]);
});

test("a video is not exported before its words are there", async ({ page }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await page.getByTestId("tool-split").waitFor();
  await page.evaluate(() => {
    const { useEditor } = (window as any).cutstorm;
    const { media } = useEditor.getState();
    useEditor.setState({ media: Object.fromEntries(Object.entries(media).map(([k, m]: any) => [k, { ...m, status: "pending" }])) });
  });
  await page.getByTestId("go-export").click();
  await expect(page.getByTestId("exports")).toContainText("still being recognised");
  await expect(page.getByTestId("export-button")).toBeDisabled();
});

test("the watermark is a choice in Settings, before a project and inside one", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("settings-button").click();
  const mark = page.getByTestId("watermark-toggle");
  await expect(mark).toBeChecked();
  await mark.uncheck();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings")).toHaveCount(0);

  await start(page, files.small()[0]);
  await page.getByTestId("view-edit").click();
  await page.getByTestId("tool-split").waitFor();
  await expect(page.getByTestId("watermark")).toHaveCount(0);
  await page.getByTestId("go-export").click();
  await page.getByTestId("export-button").click();
  await expect(page.locator('[data-state="done"]')).toHaveCount(1, { timeout: 60_000 });

  // The finished file is without it, so it is out of date once it is back.
  await page.getByTestId("settings-button").click();
  await mark.check();
  await page.getByTestId("close-settings").click();
  await expect(page.getByTestId("export-row")).toContainText("changed since");
  await page.getByTestId("view-edit").click();
  await expect(page.getByTestId("watermark")).toBeVisible();

  // A program has no way to turn it off.
  const refused = await page.request.put("/api/settings", { data: { watermark: false } });
  expect(refused.status()).toBe(403);
  expect(await refused.text()).toContain("by hand");
});
