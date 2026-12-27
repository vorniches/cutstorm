import { test as base, expect, type Locator, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DIR = path.join(tmpdir(), "cutstorm-e2e-files");
const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);

function made(name: string, ...args: string[]): string {
  const file = path.join(DIR, name);
  if (!existsSync(file)) {
    mkdirSync(DIR, { recursive: true });
    ffmpeg(...args, file);
  }
  return file;
}

const encode = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"];
const tone = (hz: number, volume = 0.5) => ["-f", "lavfi", "-i", `sine=f=${hz}:r=48000,volume=${volume}`];

const bursts = ["-f", "lavfi", "-i", "anoisesrc=r=48000:a=0.3:seed=7:d=14,volume='gt(sin(t*7)+sin(t*11.3)+sin(t*3.1),0)':eval=frame"];

export const files = {
  long: () => made("long.mp4", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=24", ...tone(300), ...encode),
  small: () => [["red", "720x1280", 2], ["green", "1280x720", 3], ["blue", "720x1280", 4]].map(([colour, size, d], i) =>
    made(`${colour}.mp4`, "-f", "lavfi", "-i", `color=c=${colour}:s=${size}:r=30:d=${d}`, ...tone(300 * (i + 1), i === 1 ? 0.05 : 0.5), ...encode)),
  /** One uneven noise, recorded twice: the camera was switched on 1.5 s after the microphone. */
  microphone: () => made("microphone.wav", ...bursts, "-t", "14"),
  camera: () => made("camera.mp4", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=10", ...bursts,
    "-filter_complex", "[1]atrim=1.5,asetpts=PTS-STARTPTS,lowpass=2500,volume=0.3[a]", "-map", "0:v", "-map", "[a]", ...encode),
  picture: () => made("picture.png", "-f", "lavfi", "-i", "color=c=blue:s=400x800", "-frames:v", "1"),
  /** The hit is 0.3 s after the start. */
  whoosh: () => made("whoosh.wav", "-f", "lavfi", "-i", "aevalsrc='0.9*sin(2000*t)*exp(-60*abs(t-0.3))':s=48000:d=0.8"),
  song: () => made("song.m4a", ...tone(440), "-t", "9", "-c:a", "aac"),
};

const SENTENCES = ["Here is the first thing.", "The second is a surprise.", "The third is a secret.", "And that is all."];
export const transcript = SENTENCES.map((text, i) => {
  const words = text.split(" ").map((w, k, all) => ({ start: 1 + i * 5 + (k * 3) / all.length, end: 1 + i * 5 + ((k + 0.9) * 3) / all.length, text: w }));
  return { start: words[0].start, end: words[words.length - 1].end, text, words };
});

/** Pages must not complain, except about what a test breaks on purpose. */
export const test = base.extend<{ calm: void }>({
  calm: [async ({ page }, use) => {
    const errors: string[] = [];
    // WebKit's words for a request cut off by leaving the page. All of ours go to our own server.
    page.on("pageerror", (e) => e.message.endsWith("due to access control checks.") || errors.push(e.message));
    await use();
    expect(errors).toEqual([]);
  }, { auto: true }],
});
export { expect };

export const isPhone = (page: Page) => page.viewportSize()!.width < 900;
export const view = (page: Page) => page.getByTestId("editor").getAttribute("data-view");
export const projectId = (page: Page) => new URL(page.url()).searchParams.get("project")!;

/** The project as the server has it, when everything is saved. */
export async function saved(page: Page) {
  await page.waitForTimeout(1300);
  const r = await (await page.request.get(`/api/projects/${projectId(page)}`)).json();
  return r.project ?? r;
}

export async function start(page: Page, input: string | string[], words = false): Promise<void> {
  await page.goto("/");
  await page.getByTestId("generate-subs-toggle").uncheck();
  await page.getByTestId("file-input").setInputFiles(input);
  await page.getByTestId("editor").waitFor();
  await expect(page.getByTestId("upload")).toHaveCount(0);
  if (!words) return;
  const p = await saved(page);
  await page.request.put(`/api/media/${p.sources[0].media_id}/transcript`, { data: { segments: transcript } });
  await page.reload();
  await page.getByTestId("editor").waitFor();
}

export async function panel(page: Page, name: "words" | "captions" | "frame" | "sound" | "takes" | "settings" | "inserts" | "pauses"): Promise<void> {
  const phone = isPhone(page);
  if (phone && (await page.getByTestId("close-panel").count())) await page.getByTestId("close-panel").click();
  const id = name === "pauses" ? "tool-pauses" : phone ? `tool-${name === "captions" ? "text" : name}` : `tab-${name}`;
  await page.getByTestId(id).click();
  await expect(page.getByTestId("panel")).toHaveAttribute("data-panel", name);
}

/** Flips the switch of the watermark the way the editor does: from a page. */
export async function watermark(page: Page, on: boolean): Promise<void> {
  const base = test.info().project.use.baseURL!;
  const r = await page.request.put("/api/settings/watermark", { data: { on }, headers: { origin: new URL(base).origin } });
  expect(r.ok()).toBe(true);
}

export async function closePanel(page: Page): Promise<void> {
  if (isPhone(page)) await page.getByTestId("close-panel").click();
}

export async function drag(page: Page, what: Locator, dx: number, dy: number): Promise<void> {
  const r = (await what.boundingBox())!;
  const [x, y] = [r.x + r.width / 2, r.y + r.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
  await page.mouse.up();
}

/** Position and length, in seconds. */
export async function time(page: Page): Promise<[number, number]> {
  const text = await page.getByTestId("time").innerText();
  return text.split(" / ").map((t) => t.split(":").reduce((sum, x) => sum * 60 + Number(x), 0)) as [number, number];
}

export async function exportAll(page: Page): Promise<string[]> {
  await page.getByTestId("go-export").click();
  await page.getByTestId("export-button").click();
  const rows = page.getByTestId("export-row");
  await expect(page.locator('[data-testid="export-row"][data-state="done"]')).toHaveCount(await rows.count(), { timeout: 80_000 });
  const out: string[] = [];
  for (const link of await page.getByTestId("save-file").all()) {
    const r = await page.request.get((await link.getAttribute("href"))!);
    expect(r.ok()).toBe(true);
    const file = path.join(DIR, `out-${out.length}.mp4`);
    (await import("node:fs")).writeFileSync(file, await r.body());
    out.push(file);
  }
  return out;
}

export function probe(file: string): { width: number; height: number; duration: number } {
  const [width, height, duration] = execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,duration", "-of", "csv=p=0", file,
  ]).toString().trim().split(",").map(Number);
  return { width, height, duration };
}

/** The colour in the middle of a frame. */
export function colourAt(file: string, t: number): "red" | "green" | "blue" {
  const [r, g, b] = execFileSync("ffmpeg", [
    "-v", "error", "-ss", String(t), "-i", file, "-frames:v", "1", "-vf", "crop=2:2:iw/2:ih/2,scale=1:1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
  ]);
  return r > g && r > b ? "red" : g > b ? "green" : "blue";
}
