/** The page and the server must agree where every frame and word goes. */
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { camera, captions, fitted, framed, laid, place, placeEffects, placeInserts, pose, region } from "../src/project/timeline";
import { divideInto, divideLine } from "../src/project/line";

const cases = JSON.parse(readFileSync("../backend/tests/cases/timeline_cases.json", "utf8"));

test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "needs no browser"));

for (const c of cases.place) {
  test(`place: ${c.name}`, () => {
    expect(place(c.clips, c.fps).map((p) => [p.firstFrame, p.frames])).toEqual(c.frames);
  });
}

for (const c of cases.captions) {
  test(`captions: ${c.name}`, () => {
    const shown = captions(place(c.clips, c.fps), (m) => c.transcript[m]);
    expect(shown.length).toBe(c.expected.length);
    shown.forEach((s, i) => {
      const want = c.expected[i];
      expect(s.text).toBe(want.text);
      expect(s.start).toBeCloseTo(want.start);
      expect(s.end).toBeCloseTo(want.end);
      expect(s.words!.map((w) => w.text)).toEqual(want.words.map((w: [number, number, string]) => w[2]));
      s.words!.forEach((w, k) => {
        expect(w.start).toBeCloseTo(want.words[k][0]);
        expect(w.end).toBeCloseTo(want.words[k][1]);
      });
    });
  });
}

for (const c of cases.framed) {
  test(`framed: ${c.name}`, () => {
    const rect = framed(...(c.args as Parameters<typeof framed>));
    rect.forEach((v, i) => expect(v).toBeCloseTo(c.rect[i], 1));
  });
}

for (const c of cases.region) {
  test(`region: ${c.name}`, () => {
    fitted(c.rect, c.fit).forEach((v, i) => expect(v).toBeCloseTo(c.real[i], 1));
    region(c.fit).forEach((v, i) => expect(v).toBeCloseTo(c.seen[i]));
  });
}

test("a text is divided with its words", () => {
  const said = (text: string) => text.split(" ").map((t, i) => ({ text: t, start: i, end: i + 0.8 }));
  expect(divideLine("Jia Tan helps the project. Nobody knows him.", said("Zhetan helps the project. Nobody knows him."), 4)).toEqual(["Jia Tan helps the project.", "Nobody knows him."]);
  expect(divideLine("We thank Jia Tan. He left.", said("We thank Zhetan. He left."), 3)).toEqual(["We thank Jia Tan.", "He left."]);
  expect(divideLine("We thank Jia Tan. He left.", said("We thank Zhetan. He left."), 2)).toEqual(["We thank", "Jia Tan. He left."]);
  expect(divideInto("One two three four.", said("One two three four."), [1, 3])).toEqual(["One", "two three", "four."]);
});

for (const c of cases.laid) {
  test(`laid: ${c.name}`, () => {
    const [src, target, mode, x, y, size] = c.args;
    laid(src, target, mode, x, y, size).forEach((v, i) => expect(v).toBeCloseTo(c.rect[i], 1));
  });
}

for (const c of cases.pinned) {
  test(`pinned: ${c.name}`, () => {
    const placed = place(c.clips, c.fps);
    expect(placeInserts(placed, c.fps, c.inserts).map((s) => [s.insert.id, s.firstFrame, s.frames])).toEqual(c.frames);
    const heard = placeEffects(placed, c.fps, c.effects);
    expect(heard.map((e) => e.effect.id)).toEqual(c.starts.map((s: [string, number]) => s[0]));
    heard.forEach((e, i) => expect(e.start).toBeCloseTo(c.starts[i][1]));
  });
}

for (const c of cases.camera) {
  test(`camera: ${c.name}`, () => {
    const at = camera(c.clip, (f) => framed(c.size, c.target, f?.mode ?? "fill", f?.x ?? 50, f?.y ?? 50, f?.zoom ?? 1));
    for (const [t, rect] of c.at) at(t).forEach((v, i) => expect(Math.abs(v - rect[i])).toBeLessThan(0.1));
  });
}

for (const c of cases.poses) {
  test(`pose: ${c.name}`, () => {
    const placed = place([{ id: "a", media_id: "a", in_sec: c.clip[0], out_sec: c.clip[1] } as any], c.fps);
    const [shown] = placeInserts(placed, c.fps, [c.insert]);
    expect([shown.firstFrame - shown.before, shown.before + shown.frames + shown.after]).toEqual(c.span);
    for (const [n, rect, shade, back] of c.at) {
      const p = pose(shown, c.rect, c.target, n);
      p.rect.forEach((v, i) => expect(v).toBeCloseTo(rect[i], 2));
      expect(p.shade).toBeCloseTo(shade);
      expect(p.back).toBeCloseTo(back);
    }
  });
}
