/** Film the real editor, frame by frame, with a pointer that moves on the beat.
 *  node film.mjs <address of the project> <folder for the frames> [shot] */
import { chromium, devices } from "../../frontend/node_modules/playwright/index.mjs";
import { mkdirSync } from "node:fs";

const [address, folder, only] = process.argv.slice(2);
const BAR = 51.4286; // frames, at 30 a second
const BEAT = BAR / 4;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
const id = (name) => `[data-testid="${name}"]`;
const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const mix = (a, b, t) => a + (b - a) * t;
const middle = async (name, dx = 0.5, dy = 0.5) => {
  const r = await page.locator(id(name)).first().boundingBox();
  return [r.x + r.width * dx, r.y + r.height * dy];
};

async function open() {
  await page.goto(address);
  await page.locator(id("editor")).waitFor();
  await page.locator(id("view-edit")).click();
  await page.locator(id("tab-captions")).click();
  await page.waitForTimeout(5000);
  await page.evaluate(() => {
    const e = document.createElement("div");
    e.id = "pointer";
    e.style.cssText = "position:fixed;left:0;top:0;z-index:99999;pointer-events:none;filter:drop-shadow(0 2px 3px #000a)";
    e.innerHTML = '<i style="position:absolute;left:-19px;top:-19px;width:38px;height:38px;border-radius:50%;background:#d9f224;opacity:0"></i><svg width="26" height="32" viewBox="0 0 26 32" style="position:relative"><path d="M2 1v24l6.2-5.6 4 9.6 4.6-2-4-9.3H21z" fill="#fff" stroke="#111" stroke-width="1.8" stroke-linejoin="round"/></svg>';
    document.body.append(e);
  });
}
const forward = () => page.evaluate(() => document.querySelector('[data-testid="frame-on"]')?.click());

/** `path`: [frame, x, y]; `acts`: {frame: what happens}; `view`: x, y, width of what is seen, from and to. */
async function shoot(name, bars, { view, path, acts = {}, plays = true }) {
  if (only && only !== name) return;
  const dir = `${folder}/${name}`;
  mkdirSync(dir, { recursive: true });
  const frames = Math.ceil(BAR * bars) + 2;
  let pressed = -99;
  for (let f = 0; f < frames; f++) {
    let i = path.findIndex((p) => p[0] > f);
    if (i === -1) i = path.length;
    const a = path[Math.max(0, i - 1)], b = path[Math.min(path.length - 1, i)];
    const t = b[0] === a[0] ? 1 : ease((f - a[0]) / (b[0] - a[0]));
    const [x, y] = [mix(a[1], b[1], t), mix(a[2], b[2], t)];
    await page.mouse.move(x, y);
    const act = acts[f];
    if (act) { if (act !== "up") pressed = f; await (act === "down" ? page.mouse.down() : act === "up" ? page.mouse.up() : act === "click" ? page.mouse.click(x, y) : act()); }
    if (plays) await forward();
    await page.evaluate(([x, y, k]) => {
      const e = document.getElementById("pointer");
      e.style.transform = `translate(${x}px,${y}px)`;
      const ring = e.querySelector("i");
      ring.style.opacity = k < 0 || k > 9 ? 0 : 0.75 * (1 - k / 9);
      ring.style.transform = `scale(${0.3 + (k / 9) * 1.1})`;
    }, [x, y, f - pressed]);
    await page.waitForTimeout(plays ? 70 : 25);
    const k = 1 - (1 - f / frames) ** 2;
    const w = mix(view[0][2], view[1][2], k);
    const clip = { x: mix(view[0][0], view[1][0], k), y: mix(view[0][1], view[1][1], k), width: w, height: (w * 9) / 16 };
    await page.screenshot({ path: `${dir}/${String(f).padStart(4, "0")}.jpg`, type: "jpeg", quality: 93, clip });
  }
  console.log(name, frames);
}

await open();
const at = (beat) => Math.round(beat * BEAT);
await shoot("whole", 1, {
  view: [[0, 0, 1600], [130, 40, 1330]],
  path: [[0, 1180, 560], [at(3), 1330, 230]],
});
const [bold, clean, loud, paper] = [await middle("look-Bold"), await middle("look-Clean"), await middle("look-Loud"), await middle("look-Paper")];
await shoot("looks", 1, {
  view: [[560, 20, 1040], [600, 36, 1000]],
  path: [[0, 1330, 240], [at(1) - 1, ...loud], [at(1) + 3, ...loud], [at(2) - 1, ...paper], [at(2) + 3, ...paper], [at(3) - 1, ...clean], [at(3) + 3, ...clean], [at(4), ...bold]],
  acts: { [at(1)]: "click", [at(2)]: "click", [at(3)]: "click" },
});
await page.locator(id("look-Bold")).click();
// A clip is chosen, and its end is pulled.
await page.locator(id("clip")).nth(1).click({ position: { x: 200, y: 30 } });
await page.waitForTimeout(400);
const edge = await middle("handle-out", 0.35, 0.5);
await shoot("strip", 1, {
  plays: false,
  view: [[430, 495, 720], [470, 520, 660]],
  path: [[0, 900, 690], [at(1) - 1, ...edge], [at(1) + 1, ...edge], [at(2.6), edge[0] - 130, edge[1]], [at(3), edge[0] - 130, edge[1]], [at(4), edge[0] - 200, edge[1] - 60]],
  acts: { [at(1)]: "down", [at(3)]: "up" },
});
await browser.close();

// The same project on a phone.
if (!only || only === "phone") {
  const small = await chromium.launch();
  const phone = await small.newPage({ ...devices["Pixel 7"], viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  await phone.goto(address);
  await phone.locator(id("editor")).waitFor();
  await phone.locator(id("view-edit")).click();
  await phone.waitForTimeout(5000);
  mkdirSync(`${folder}/phone`, { recursive: true });
  const strip = phone.locator(".strip-scroll");
  for (let f = 0; f < BAR + 2; f++) {
    // As if a finger pulled the strip.
    await strip.evaluate((e, x) => { e.scrollLeft = x; }, 60 + 330 * ease(f / 48));
    await phone.waitForTimeout(110);
    await phone.screenshot({ path: `${folder}/phone/${String(f).padStart(4, "0")}.jpg`, type: "jpeg", quality: 93 });
  }
  await small.close();
}
