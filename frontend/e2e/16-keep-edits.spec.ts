import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { SAMPLE_5S } from "./_helpers";

// Edits must reach the server, and only the project they were made in.

/** A project with known subtitles, no whisper involved. */
async function createProject(request: APIRequestContext, text: string, salt: number): Promise<string> {
  const video = Buffer.concat([readFileSync(SAMPLE_5S), Buffer.alloc(salt)]); // another id, same video
  const res = await request.post("/api/projects", {
    multipart: {
      video: { name: `${text}.mp4`, mimeType: "video/mp4", buffer: video },
      manifest: JSON.stringify({ name: text, language: "en", segments: [{ start: 0, end: 4, text, words: [] }] }),
    },
  });
  expect(res.ok(), await res.text()).toBeTruthy();
  return (await res.json()).video_id;
}

const saved = async (request: APIRequestContext, id: string) => (await request.get(`/api/transcripts/${id}`)).json();
const savedText = async (request: APIRequestContext, id: string) => (await saved(request, id)).segments[0].text;
const text = (page: Page) => page.getByTestId("segment-0-text");

async function open(page: Page, id: string, expected: string) {
  await page.goto(`/?project=${id}`);
  await expect(text(page)).toHaveValue(expected);
}

async function switchTo(page: Page, id: string, expected: string) {
  await page.getByTestId("open-sidebar").click();
  await page.getByTestId(`sidebar-item-${id}`).click({ position: { x: 30, y: 10 } });
  await expect(text(page)).toHaveValue(expected);
}

let a = "";
let b = "";
test.beforeEach(async ({ request }) => {
  a = await createProject(request, "text A", 8);
  b = await createProject(request, "text B", 16);
});

test("undo stays inside the open project", async ({ page }) => {
  await open(page, a, "text A");
  await text(page).fill("edited A");
  await switchTo(page, b, "text B");
  await expect(page.getByTestId("undo-button")).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(text(page)).toHaveValue("text B");
});

test("playback neither fills the undo history nor rewrites localStorage", async ({ page }) => {
  await open(page, a, "text A");
  await text(page).fill("edited A");
  await text(page).blur();
  const writes = await page.evaluate(async () => {
    let n = 0;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { n++; return setItem.call(this, k, v); };
    const store = (window as any).useStore;
    for (let i = 0; i < 200; i++) store.getState().setCurrentTime(i / 50);
    return n;
  });
  expect(writes).toBe(0);
  await page.getByTestId("undo-button").click();
  await expect(text(page)).toHaveValue("text A");
});

test("an edit survives switching projects right away", async ({ page, request }) => {
  await open(page, a, "text A");
  await text(page).fill("edited A");
  await switchTo(page, b, "text B");
  await expect.poll(() => savedText(request, a)).toBe("edited A");
  expect(await savedText(request, b)).toBe("text B");
  await switchTo(page, a, "edited A");
});

test("an edit survives reloading the page right away", async ({ page, request }) => {
  await open(page, a, "text A");
  await text(page).fill("edited A");
  await page.reload();
  await expect(text(page)).toHaveValue("edited A");
  await expect.poll(() => savedText(request, a)).toBe("edited A");
});

test("an edit too large for a parting request survives a reload", async ({ page, request }) => {
  const long = "long text ".repeat(9000).trim();
  await open(page, a, "text A");
  await text(page).fill(long);
  await page.reload();
  await expect(text(page)).toHaveValue(long);
  expect(await savedText(request, a)).toBe(long);
});

test("an edit made while the server is down is saved later", async ({ page, request }) => {
  await open(page, a, "text A");
  await page.route("**/api/transcripts/*", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()));
  await text(page).fill("edited A");
  await page.waitForTimeout(1500);
  await page.unroute("**/api/transcripts/*");
  await expect.poll(() => savedText(request, a), { timeout: 10_000 }).toBe("edited A");
});

test("undo keeps segments that arrived after the edit", async ({ page }) => {
  await open(page, a, "text A");
  await page.evaluate(() => {
    const s = (window as any).useStore.getState();
    s.setStyle({ font_size: 99 });
    s.appendSegment({ start: 4, end: 5, text: "late", words: [] }, 1);
  });
  await page.getByTestId("undo-button").click();
  const state = await page.evaluate(() => {
    const s = (window as any).useStore.getState();
    return { size: s.style.font_size, texts: s.segments.map((x: { text: string }) => x.text) };
  });
  expect(state.size).not.toBe(99);
  expect(state.texts).toEqual(["text A", "late"]);
});

test("uploading the same video again reopens its project", async ({ page, request }) => {
  await request.put(`/api/transcripts/${a}`, {
    data: { project: { ...(await saved(request, a)).project, position: { x_pct: 11, y_pct: 22 } } },
  });
  await page.goto("/");
  await page.getByTestId("generate-subs-toggle-label").click();
  await page.getByTestId("file-input").setInputFiles({
    name: "again.mp4", mimeType: "video/mp4", buffer: Buffer.concat([readFileSync(SAMPLE_5S), Buffer.alloc(8)]),
  });
  await expect(text(page)).toHaveValue("text A");
  await page.waitForTimeout(1500); // let autosave run
  const after = await saved(request, a);
  expect(after.project.position).toEqual({ x_pct: 11, y_pct: 22 });
  expect(after.segments).toHaveLength(1);
});

test("export without a progress connection reports it and can be retried", async ({ page }) => {
  await open(page, a, "text A");
  await page.evaluate(() => {
    (window as any).WebSocket = class {
      onerror?: () => void;
      constructor() { setTimeout(() => this.onerror?.(), 10); }
      close() {}
    };
  });
  await page.getByTestId("export-button").click();
  await expect(page.getByTestId("error-toast")).toContainText("Lost connection");
  await expect(page.getByTestId("export-button")).toHaveText("Export");
});

test("splitting in the middle of a word keeps every word", async ({ page }) => {
  await open(page, a, "text A");
  const split = (at: number) => page.evaluate((t) => {
    const store = (window as any).useStore;
    const words = ["one", "two", "three"].map((w, i) => ({ start: i, end: i + 1, text: w }));
    const segments = [{ start: 0, end: 3, text: "one two three", words }];
    store.setState({ segments, segmentsSource: segments, currentTime: t });
    store.getState().splitAtCurrent();
    return store.getState().segments.map((s: any) => [s.start, s.end, s.text, s.words.at(0).start, s.words.at(-1).end]);
  }, at);
  expect(await split(1.3)).toEqual([[0, 1.3, "one", 0, 1], [1.3, 3, "two three", 1.3, 3]]);
  expect(await split(1.7)).toEqual([[0, 1.7, "one two", 0, 1.7], [1.7, 3, "three", 2, 3]]);
  expect(await split(0.2)).toEqual([[0, 3, "one two three", 0, 3]]); // nothing to the left yet
});

test("an extra track is transcribed in the language it is spoken in", async ({ page }) => {
  await open(page, a, "text A");
  let body = "";
  await page.route("**/api/transcribe-extra?*", (route) => {
    body = route.request().postData() ?? "";
    return route.fulfill({ json: { extra_audio_id: "0123456789abcdef", duration: 1, language: "ru", segments: [] } });
  });
  await page.evaluate(() => (window as any).useStore.getState()
    .addExtraTrack({ id: "0123456789abcdef", name: "voice", duration: 1, volume: 1 }));
  await page.getByTestId("extra-transcribe-button-0123456789abcdef").click();
  await expect.poll(() => body).toMatch(/name="language"\s+auto\s/);
});
