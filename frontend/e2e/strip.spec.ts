/** The strip under a real finger: these go through the browser's own touch input. */
import type { CDPSession, Page } from "@playwright/test";
import { expect, files, isPhone, saved, start, test, time } from "./helpers";

async function finger(page: Page): Promise<{ cdp: CDPSession; down: (x: number, y: number) => Promise<void>; to: (x: number, y: number) => Promise<void>; up: () => Promise<void> }> {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: string, points: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as any, touchPoints: points });
  return { cdp, down: (x, y) => send("touchStart", [{ x, y }]).then(() => {}), to: (x, y) => send("touchMove", [{ x, y }]).then(() => {}), up: () => send("touchEnd", []).then(() => {}) };
}

const left = (page: Page) => page.locator(".strip-scroll").evaluate((e) => e.scrollLeft);

for (const view of ["cut", "edit"]) {
  test(`a flick rolls the strip in ${view}, and it goes on after the finger`, async ({ page }, info) => {
    test.skip(info.project.name !== "phone", "needs a finger");
    await start(page, files.long());
    await page.getByTestId(`view-${view}`).click();
    await expect(page.locator(".strip.centred")).toBeVisible();
    const box = (await page.locator(".strip-scroll").boundingBox())!;
    const { cdp } = await finger(page);
    // Move by move: on Linux, Chromium's own scroll gesture ends without having moved.
    // The times are given, so that the finger is as fast on a slow computer: 1600 pixels a second.
    const y = Math.round(box.y + box.height / 2);
    const begun = Date.now() / 1000 - 0.2;
    const send = (type: "touchStart" | "touchMove" | "touchEnd", step: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 330 - 16 * step, y }], timestamp: begun + step / 100 });
    await send("touchStart", 0);
    for (let step = 1; step <= 10; step++) await send("touchMove", step);
    await send("touchEnd", 10);
    await page.waitForTimeout(900);
    const rested = await left(page);
    // The finger went 160.
    expect(rested).toBeGreaterThan(220);
    // The video is where the strip stopped.
    const scale = await page.locator(".strip-scroll").evaluate((e) => (e.scrollWidth - e.clientWidth) / 24);
    await expect.poll(async () => Math.abs((await time(page))[0] - rested / scale)).toBeLessThan(0.3);
    // And nothing pulls it back.
    await page.waitForTimeout(300);
    expect(Math.abs((await left(page)) - rested)).toBeLessThan(2);
  });
}

test("a clip is held and put elsewhere on the strip", async ({ page }, info) => {
  const small = files.small();
  await start(page, small);
  const before = (await saved(page)).outputs[0].clips.map((c: any) => c.id);
  await page.getByTestId("view-edit").click();
  const clip = (await page.getByTestId("clip").first().boundingBox())!;
  const y = clip.y + clip.height / 2;
  if (info.project.name === "phone") {
    const x = clip.x + 30;
    const { down, to, up } = await finger(page);
    await down(x, y);
    await page.waitForTimeout(450);
    await expect(page.getByTestId("sorting")).toBeVisible();
    for (let d = 10; d <= 130; d += 20) await to(x + d, y);
    await up();
  } else {
    await page.mouse.move(clip.x + 30, y);
    await page.mouse.down();
    // Only on a strip that itself moves a mouse has to wait like a finger.
    if (isPhone(page)) await page.waitForTimeout(450);
    await page.mouse.move(clip.x + (isPhone(page) ? 160 : 170), y, { steps: 8 });
    await expect(page.getByTestId("sorting")).toBeVisible();
    await page.mouse.up();
  }
  await expect(page.getByTestId("sorting")).toHaveCount(0);
  const after = (await saved(page)).outputs[0].clips.map((c: any) => c.id);
  expect(after).toEqual([before[1], before[2], before[0]]);
  await page.getByTestId("undo").click();
  expect((await saved(page)).outputs[0].clips.map((c: any) => c.id)).toEqual(before);
});
