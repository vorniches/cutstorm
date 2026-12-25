import { expect, files, isPhone, panel, start, test } from "./helpers";

test("everything fits and can be touched", async ({ page }) => {
  await start(page, files.long(), true);
  const check = async (where: string) => {
    const bad = await page.evaluate((phone) => {
      const out: string[] = [];
      if (document.documentElement.scrollWidth > innerWidth || document.documentElement.scrollHeight > innerHeight + 1) out.push("the page scrolls");
      for (const el of document.querySelectorAll<HTMLElement>("button, a.button, .filebutton, select, input:not([type=file])")) {
        const r = el.getBoundingClientRect();
        if (!r.width || el.closest(".handle, .strip, details:not([open]) > :not(summary)")) continue;
        const name = `${el.dataset.testid ?? el.textContent} ${Math.round(r.width)}x${Math.round(r.height)}`;
        const scrolls = el.closest(".tools, .scroll, .panel-body, .words, .left, .home");
        if (!scrolls && (r.left < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1)) out.push(`outside: ${name}`);
        const small = el.matches("input[type=checkbox], input[type=range], input[type=color]");
        if (phone && !small && (r.height < 40 || r.width < 36)) out.push(`too small to touch: ${name}`);
      }
      return out;
    }, isPhone(page));
    expect(bad, where).toEqual([]);
  };
  await check("cut");
  await page.getByTestId("view-join").click();
  await page.getByTestId("tile").click();
  await check("join");
  await page.getByTestId("view-edit").click();
  await check("edit");
  const stage = (await page.locator(".stage").boundingBox())!;
  expect(stage.width).toBeGreaterThan(isPhone(page) ? 300 : 700);
  for (const name of ["words", "captions", "frame", "sound", "inserts", "takes", "pauses"] as const) {
    await panel(page, name);
    await check(name);
  }
  await panel(page, "frame");
  await page.getByTestId("move-punch").click();
  await page.getByTestId("move-chosen").waitFor();
  await check("a move");
  if (isPhone(page)) await page.getByTestId("close-panel").click();
  await page.getByTestId("go-export").click();
  await check("export");
  await page.getByTestId("go-home").click();
  await expect(page.getByTestId("home")).toBeVisible();
});
