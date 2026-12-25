/** The page and the server must agree where every frame and word goes. */
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { captions, framed, place } from "../src/project/timeline";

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
