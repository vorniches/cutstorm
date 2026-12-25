import { devices } from "@playwright/test";
import { expect, files, projectId, saved, start, test } from "./helpers";

test("an upload survives a broken connection and a closed page", async ({ page }) => {
  let parts = 0;
  const asked: number[] = [];
  await page.route("**/api/uploads/*?offset=*", async (route) => {
    asked.push(Number(route.request().url().split("offset=")[1]));
    if (++parts === 2) return route.abort();
    if (parts > 3) return new Promise(() => {}); // stuck
    return route.continue();
  });
  // Enough for several parts, whatever is inside.
  const { execFileSync } = await import("node:child_process");
  const big = `${files.long().replace("long.mp4", "")}big.mp4`;
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=10", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "20M", "-minrate", "20M", "-maxrate", "20M", "-bufsize", "20M", "-x264-params", "nal-hrd=cbr", big]);
  await page.goto("/");
  await page.getByTestId("generate-subs-toggle").uncheck();
  await page.getByTestId("file-input").setInputFiles(big);
  await page.getByTestId("editor").waitFor();
  // It is edited while it uploads.
  await page.getByTestId("mark-button").click();
  await page.getByTestId("play").click();
  await page.waitForTimeout(1000);
  await page.getByTestId("mark-button").click();
  await expect(page.getByTestId("output")).toHaveCount(1);
  await expect.poll(() => parts).toBeGreaterThan(3);
  await page.waitForTimeout(1300);
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.reload();
  await expect(page.getByTestId("output")).toHaveCount(1);
  const again = page.waitForRequest(/offset=/);
  await page.getByTestId("choose-again").setInputFiles(big);
  expect(Number((await again).url().split("offset=")[1])).toBeGreaterThan(0);
  await expect(page.locator('[data-testid^="upload"]')).toHaveCount(0);
  const p = await saved(page);
  expect((await page.request.get(`/api/media/${p.sources[0].media_id}`)).ok()).toBe(true);
  expect(p.outputs[0].clips[0].media_id).toBe(p.sources[0].media_id);
});

test("changes made without a connection are saved later", async ({ page, context }) => {
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await saved(page);
  await context.setOffline(true);
  await page.getByTestId("tool-copy").click();
  await expect(page.getByTestId("saving")).toHaveAttribute("data-state", "offline");
  await context.setOffline(false);
  await expect.poll(async () => (await saved(page)).outputs[0].clips.length, { timeout: 30_000 }).toBe(2);
});

test("changes made on two devices at once lose nothing", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "has both devices itself");
  await start(page, files.long());
  await page.getByTestId("view-edit").click();
  await saved(page);
  const first = projectId(page);
  const other = await (await browser.newContext({ baseURL: new URL(page.url()).origin })).newPage();
  await page.context().setOffline(true);
  await page.getByTestId("tool-copy").click();
  await other.goto(`/?project=${first}&view=edit`);
  await other.getByTestId("tool-copy").click();
  await other.getByTestId("tool-copy").click();
  await expect(other.getByTestId("clip")).toHaveCount(3);
  await saved(other);
  await page.context().setOffline(false);
  // The late one goes on in a copy.
  await expect.poll(() => projectId(page), { timeout: 30_000 }).not.toBe(first);
  await expect(page.getByTestId("toast")).toContainText("copy");
  expect((await saved(page)).outputs[0].clips).toHaveLength(2);
  expect((await saved(other)).outputs[0].clips).toHaveLength(3);
});

test("a file that is no video is refused", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("file-input").setInputFiles({ name: "notes.mp4", mimeType: "video/mp4", buffer: Buffer.from("nothing like a video") });
  await expect(page.getByTestId("toast")).toContainText("damaged");
  await expect(page.getByTestId("home")).toBeVisible();
});

test("a phone is let in by the code and takes turns with the computer", async ({ page, browser }, info) => {
  test.skip(info.project.name !== "desktop", "has both devices itself");
  await page.goto("/");
  await page.getByTestId("phone-button").click();
  const link = new URL((await page.getByTestId("qr").getAttribute("data-text"))!);

  const phone = await (await browser.newContext({ ...devices["Pixel 7"], baseURL: link.origin })).newPage();
  const on = (id: string) => phone.getByTestId(id);
  await phone.goto(link.origin);
  await expect(on("pair-page")).toBeVisible();
  expect((await phone.request.get("/api/projects")).status()).toBe(401);
  await on("pair-code").fill("AAAAAA");
  await on("pair-submit").click();
  await expect(phone.locator(".error")).toBeVisible();
  await on("pair-code").fill(link.hash.slice(1));
  await on("pair-submit").click();
  await expect(on("home")).toBeVisible();
  await expect(page.getByTestId("paired-phone")).toHaveCount(1);
  await page.getByLabel("Close").click();

  await start(phone, files.long());
  await on("view-edit").click();
  await saved(phone);
  await page.goto(`/?project=${projectId(phone)}`);
  await expect(on("edited-on")).toContainText("the computer");
  await expect(on("tool-split")).toBeDisabled();
  await page.getByTestId("tool-copy").click();
  await expect(on("clip")).toHaveCount(2);
  await on("edit-here").click();
  await expect(page.getByTestId("edited-on")).toBeVisible();
  await expect(on("edited-on")).toHaveCount(0);
  await on("tool-copy").click();
  await expect(page.getByTestId("clip")).toHaveCount(3);

  await page.getByTestId("phone-button").click();
  await page.getByTestId("remove-phone").click();
  await page.getByTestId("remove-phone").click();
  await expect(page.getByTestId("paired-phone")).toHaveCount(0);
  await phone.reload();
  await expect(on("pair-page")).toBeVisible();
});
