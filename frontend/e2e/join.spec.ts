import type { Page } from "@playwright/test";
import { colourAt, expect, exportAll, files, isPhone, probe, saved, start, test, time, view } from "./helpers";

const names = (page: Page) => page.getByTestId("tile").locator("small").allInnerTexts();

async function moveTile(page: Page, from: number, to: number): Promise<void> {
  const middle = async (i: number) => {
    const r = (await page.getByTestId("tile").nth(i).boundingBox())!;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };
  const [a, z] = [await middle(from), await middle(to)];
  const chromium = page.context().browser()!.browserType().name() === "chromium";
  if (!isPhone(page) || !chromium) {
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(z.x, z.y, { steps: 8 });
    await page.mouse.up();
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: string, points: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints: points });
  await touch("touchStart", [a]);
  await page.waitForTimeout(500);
  for (let i = 1; i <= 8; i++) await touch("touchMove", [{ x: a.x + ((z.x - a.x) * i) / 8, y: a.y + ((z.y - a.y) * i) / 8 }]);
  await touch("touchEnd", []);
}

test("small videos become one", async ({ page }) => {
  await start(page, files.small());
  expect(await view(page)).toBe("join");
  await expect(page.getByTestId("tile")).toHaveCount(3);
  expect(await names(page)).toEqual(["0:02.0", "0:03.0", "0:04.0"]);

  await moveTile(page, 0, 1);
  await expect.poll(() => names(page)).toEqual(["0:03.0", "0:02.0", "0:04.0"]);
  await page.getByTestId("undo").click();
  await expect.poll(() => names(page)).toEqual(["0:02.0", "0:03.0", "0:04.0"]);

  await page.getByTestId("tile").nth(2).click();
  await page.getByTestId("move-left").click();
  await page.getByTestId("move-left").click();
  await expect.poll(() => names(page)).toEqual(["0:04.0", "0:02.0", "0:03.0"]);

  // The quiet one is made louder than the others.
  const volumes = async () => (await saved(page)).outputs[0].clips.map((c: { volume: number }) => c.volume);
  await expect.poll(async () => Math.max(...(await volumes()))).toBeGreaterThan(1.5);
  expect((await volumes())[2]).toBeGreaterThan((await volumes())[0]);

  // Played through, it ends at the end.
  await page.getByTestId("play").click();
  await expect.poll(async () => (await time(page))[0], { timeout: 20_000 }).toBeGreaterThan(8.8);

  const [file] = await exportAll(page);
  const made = probe(file);
  expect([made.width, made.height]).toEqual([1080, 1920]);
  expect(made.duration).toBeCloseTo(9, 1);
  expect([1, 5, 8].map((t) => colourAt(file, t))).toEqual(["blue", "red", "green"]);
});

test("a tile can be trimmed, copied and deleted", async ({ page }) => {
  await start(page, files.small());
  await page.getByTestId("tile").first().click();
  await page.getByTestId("tile-copy").click();
  await expect(page.getByTestId("tile")).toHaveCount(4);
  await page.getByTestId("tile-delete").click();
  await expect(page.getByTestId("tile")).toHaveCount(3);
  await page.getByTestId("tile").nth(1).click();
  await page.getByTestId("tile-trim").click();
  expect(await view(page)).toBe("edit");
  await expect(page.getByTestId("handle-in")).toBeAttached();
});
