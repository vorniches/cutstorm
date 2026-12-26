/** The page and the server must agree where every frame and word goes. */
import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { camera, captions, ducking, fitted, framed, laid, place, placeEffects, placeInserts, placeTracks, trackCaptions, pose, region, voices } from "../src/project/timeline";
import { chunks } from "../src/project/mixer";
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

for (const c of cases.sound) {
  test(`sound: ${c.name}`, () => {
    const placed = place(c.clips.map((x: any) => ({ volume: 1, ...x })), c.fps);
    const heard = placeTracks(placed, c.fps, c.tracks.map((t: any) => ({ volume: 1, ...t })));
    expect(heard.map((h) => h.track.id)).toEqual(c.heard.map((h: any) => h[0]));
    heard.forEach((h, i) => [h.start, h.end].forEach((v, k) => expect(v).toBeCloseTo(c.heard[i][k + 1], 5)));
    const sources = c.sources.map((s: any) => ({ volume: 1, ...s, linked_tracks: (s.linked_tracks ?? []).map((t: any) => ({ volume: 1, ...t })) }));
    const voice = voices(placed, heard, sources, c.source_volume, (id) => c.spoken[id] ?? []);
    const corners = ducking(voice, c.depth);
    for (const [found, wanted] of [[voice, c.voice], [corners, c.corners]]) {
      expect(found).toHaveLength(wanted.length);
      found.flat().forEach((v: number, i: number) => expect(v).toBeCloseTo(wanted.flat()[i], 5));
    }
    for (const [track, wanted] of Object.entries<any>(c.captions)) {
      const got = trackCaptions(heard, track, c.words);
      expect(got.map((s) => s.text)).toEqual(wanted.map((w: any) => w[2]));
      got.forEach((s, i) => [s.start, s.end].forEach((v, k) => expect(v).toBeCloseTo(wanted[i][k], 5)));
    }
  });
}

test("what is played of a file has no gaps, however often it is asked for", () => {
  const lane = { key: "m", file: "f", start: 1, end: 20, from: 3, volume: 1, loop: 7 };
  const all = [...chunks(lane, 0, 48000 * 30)];
  expect(all[0]).toMatchObject({ at: 48000, skip: 48000 * 3 });
  for (let i = 1; i < all.length; i++) expect(all[i].at).toBe(all[i - 1].at + all[i - 1].count);
  expect(all[all.length - 1].at + all[all.length - 1].count).toBe(48000 * 20);
  const ids = new Set(all.map((x) => x.id));
  for (let t = 0; t < 21; t += 0.37) for (const x of chunks(lane, Math.round(t * 48000), Math.round(t * 48000) + 19200)) expect(ids.has(x.id)).toBe(true);
  // A microphone that was switched on later is silent until then.
  expect([...chunks({ ...lane, loop: undefined, from: -2 }, 0, 48000 * 4)][0]).toMatchObject({ at: 48000 * 3, skip: 0 });
});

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
