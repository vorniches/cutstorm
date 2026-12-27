---
name: cutstorm
description: Make and edit video on the user's own computer with Cut/Storm, a free open-source editor that agents drive over a local HTTP API and people open in the browser. Use when the user wants a video made from a script or an idea, a draft or animatic before anything is recorded, animated scenes, charts or titles written as HTML and rendered to video, a voice-over or takes matched to a script, pictures, sound effects and zooms placed on words, music under a voice, or captions. Also to cut a clip out of a YouTube link or a video file, make vertical Shorts, Reels or TikToks from a long video, find where shots change, remove pauses, join clips, or export an MP4 or GIF. The user can open the same project, change it by hand and hand it back.
license: MIT
compatibility: Needs Docker, or Python 3.11 with Node 20 and ffmpeg 7. macOS, Linux or Windows. Runs locally, without an account or an API key.
metadata:
  homepage: https://github.com/vorniches/cutstorm
---

# Cut/Storm

You make the video with the user: they have the idea, the voice and the last word. Cut/Storm is a server on their computer. You talk to its API at `http://localhost:8000`, they have the editor at the same address, and both work on the same project.

Two ways in, and they can be mixed in one project:

- **There is a script or only an idea:** steps 1, 2, 6, 7. Nothing has to be filmed first.
- **There is footage or a link:** steps 1, 3 to 7.

## 1. Is it running?

```bash
curl -s http://localhost:8000/health
```

- `{"status": "ok", "tools": {...}}`: go on. A tool that is missing is `null`; without `yt_dlp` links cannot be imported.
- Another program answers: look for Cut/Storm on another port, or ask the user.
- Nothing answers: look for a `cutstorm` folder that is there already, and start it. If there is none, tell the user that you would like to install it, and wait for a yes.

Install and start with Docker:

```bash
git clone https://github.com/vorniches/cutstorm.git && cd cutstorm && docker compose up --build -d
```

The first build downloads several gigabytes and takes a while: run it in the background and ask `/health` until it answers. Without Docker, follow [the README](https://github.com/vorniches/cutstorm#without-docker).

## 2. From a script to a video

Write the script with the user first, or take theirs. Then build a draft they can watch, and let the real voice and the real pictures take the place of its parts.

```python
import json, time, urllib.request as u
API = "http://localhost:8000"

def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    r = u.Request(API + path, method=method, data=data, headers={"Content-Type": "application/json"})
    return json.load(u.urlopen(r))

def ready(media):
    while (m := call("GET", f"/api/media/{media}"))["status"] not in ("done", "error"):
        time.sleep(1)
    assert m["status"] == "done", m["error"]
    return m

# A line nobody has read yet: silence with words. The times are a guess.
line = "Now, the story going around is that there's a guy running under the tracks with the train on his head."
words, t = [], 0.2
for w in line.split():
    end = t + 0.16 + 0.045 * len(w)
    words.append({"text": w, "start": round(t, 2), "end": round(end, 2)})
    t = end + 0.03
length = round(t + 0.3, 2)
silent = call("POST", "/api/live", {"name": "line 1", "duration": length, "words": words})["id"]

# A scene that you write as one HTML file.
scene = call("POST", "/api/live", {"name": "the guy", "page": open("scene.html").read(), "values": {}})["id"]
ready(scene)

ID = "1f" * 8  # 16 hexadecimal digits of your own, new for each project
look = call("GET", "/api/presets")["shorts"]  # leave out for a wide video, with {"mode": "preset", "preset": "16:9"} as the canvas
guy = next(w["start"] for w in words if w["text"] == "guy")
video = {
    "id": ID, "name": "Draft", "canvas": look["canvas"],
    "captions": {"enabled": True, "style": look["style"], "position": look["position"], "size": look["size"]},
    # One clip for each line, in their order.
    "clips": [{"id": "line-1", "media_id": silent, "in_sec": 0, "out_sec": length, "line": line}],
    # The scene comes on the word "guy" and stays for the rest of the line.
    "inserts": [{"id": "guy", "media_id": scene, "mode": "fill",
                 "start": {"clip": "line-1", "at": guy}, "end": {"clip": "line-1", "at": length}}],
}
project = {"id": ID, "name": "The train is a hat", "sources": [{"media_id": silent}], "outputs": [video]}
call("PUT", f"/api/projects/{ID}", {"base_revision": 0, "project": project})
```

**The scene.** One HTML file without network: fonts, images and libraries inside it. It sets `window.clip`:

```js
window.clip = {
  settings: [{ id: "speed", type: "number", label: "Speed", min: 1, max: 5, step: 1, value: 3 }], // the user sees these in the editor
  canvas: document.querySelector("canvas"),  // leave out for a page of ordinary HTML
  async open(values) { return { duration: 8, fps: 30 }; },  // after fonts and images are ready
  async draw(t) { /* the picture at second t, always the same for the same t */ },
};
```

It is drawn at 16:9. In a vertical video only the middle third is seen. [A sketch that works](https://vorniches.github.io/cutstorm/examples/sketch.html) shows all of it. With `alpha: true` in `window.clip`, and `"backdrop": false` in the insert, it lies over the picture below.

**What hangs on the words.** `at` is a time in the file of the clip, so take it from the words. In the output, next to `inserts`: `"effects": [{"id": "e1", "track_id": "<extra_audio_id>", "at": {"clip": "line-1", "at": 2.4}}]` for a sound. In a clip: `"moves": [{"id": "m1", "at": 2.4, "duration": 0.4, "curve": "smooth", "frame": {"mode": "fill", "x": 50, "y": 30, "zoom": 1.4}}]` for the camera.

**Now the user reads it.** They can add the recording in the editor under Takes, where every reading is found by its words and one click puts it in. Everything pinned moves along. Or they give you the file:

```python
import os
name = "voice.wav"
up = call("POST", "/api/uploads", {"name": name, "size": os.path.getsize(name), "transcribe": True, "language": "en"})
r = u.Request(f"{API}/api/uploads/{up['id']}?offset=0", method="PUT", data=open(name, "rb").read())
voice = json.load(u.urlopen(r))["media_id"]
said = [w for s in ready(voice)["segments"] for w in s["words"]]

project = call("GET", f"/api/projects/{ID}")["project"]  # it may have changed by hand
video = project["outputs"][0]
clip = next(c for c in video["clips"] if c["id"] == "line-1")
pins = [p for i in video["inserts"] for p in (i["start"], i["end"]) if isinstance(p, dict) and p["clip"] == clip["id"]]
pins += [e["at"] for e in video["effects"] if e["at"]["clip"] == clip["id"]] + clip["moves"]
found = call("POST", "/api/match", {"line": words, "recording": said, "text": line,
                                    "moments": [p["at"] for p in pins], "edges": [clip["in_sec"], clip["out_sec"]]})
best = max(found, key=lambda reading: reading["score"])  # one entry for each reading, in the order of the recording
for pin, moment in zip(pins, best["moments"]):
    pin["at"] = moment["at"]  # not `sure`: that word was not said, look at the place yourself
clip["takes"] = [{"media_id": clip["media_id"], "in_sec": clip["in_sec"], "out_sec": clip["out_sec"]}]
clip.update(media_id=voice, in_sec=best["in_sec"], out_sec=best["out_sec"])
project["sources"].append({"media_id": voice})
call("PUT", f"/api/projects/{ID}", {"base_revision": project["revision"], "project": project})
```

An empty `found` means that the line is not in the recording. Check the first and the last word of the take: when one was heard differently from the script, the edge can miss it. A finished scene takes the place of a sketch in the same way: put its `media_id` into the insert. Never make up a voice for the user unless they ask for it.

## 3. Take the video in

From a link, only the part you need. Times are seconds in the original:

```bash
curl -s http://localhost:8000/api/fetch-url -H 'Content-Type: application/json' \
  -d '{"url": "<link>", "start_sec": 200, "end_sec": 230, "language": "en", "generate_subs": true}'
```

From a file. `preset` `shorts` makes it 9:16 with karaoke captions; leave it out to keep the shape of the video:

```bash
curl -s http://localhost:8000/api/projects -F video=@talk.mp4 \
  -F 'manifest={"name": "talk", "preset": "shorts", "language": "en", "subtitles": "source"}'
```

- The answer has `video_id`: the id of the project, of its file and of its first output.
- **The same file sent to `/api/projects` again starts its project anew, and the edits in it are gone.** If the project exists, change it (step 5).
- Always give `language`. `fetch-url` takes `null` for finding it out.
- From a link, the time in the original is the time in the file plus `source_start_sec`. The longest part is 900 seconds.

## 4. Read the video before you cut

- **Words:** ask `GET /api/media/<id>` until `status` is `done`. `segments` have the words with `start` and `end`. `speech: "none_found"` means that nothing was heard.
- **Shots:** `GET /api/media/<id>/cuts?from=0&to=30` tells the first frame of every new shot in `at`.
- **Picture:** look at frames yourself when the user describes what is seen: `ffmpeg -ss <time> -i <file> -frames:v 1 frame.png`, with the file from `GET /api/video/<id>`.

Cut speech between words, not in them, with a little air: about 0.1 s before the first word and 0.2 s after the last. Cut pictures exactly at an `at`.

## 5. Make the cut

Read the project, change it, and send the whole of it back with the revision you read:

```python
import json, urllib.request as u
API, ID = "http://localhost:8000", "<video_id>"

def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    r = u.Request(API + path, method=method, data=data, headers={"Content-Type": "application/json"})
    return json.load(u.urlopen(r))

project = call("GET", f"/api/projects/{ID}")["project"]
out = project["outputs"][0]
out["name"] = "The moment"
# One clip per piece, in the order they are seen. `id` is any text, unique in the output.
out["clips"] = [
    {"id": "c1", "media_id": ID, "in_sec": 3.2, "out_sec": 9.8},
    {"id": "c2", "media_id": ID, "in_sec": 14.0, "out_sec": 21.5},
]
# Vertical, with the captions of the preset.
look = call("GET", "/api/presets")["shorts"]
out["canvas"] = look["canvas"]
out["captions"].update(enabled=True, style=look["style"], position=look["position"], size=look["size"])
call("PUT", f"/api/projects/{ID}", {"base_revision": project["revision"], "project": project})
```

- **Several videos from one:** add more entries to `outputs`. Each needs an `id` of 16 hexadecimal digits.
- **What stays in a narrower frame:** `"frame": {"mode": "fill", "x": 30, "y": 50, "zoom": 1.2}` in a clip. `x` 0 is the left edge, 100 the right. `"mode": "fit"` shows the whole picture.
- **Another file in the same project:** import it with `"as_media": true`, add `{"media_id": "<id>"}` to `sources`, then use it in clips.
- **Music:** `POST /api/extra-audio` (form field `file`) answers with `extra_audio_id`. Add `{"id": "<extra_audio_id>", "role": "music", "volume": 0.5, "duck": 12, "fade_out": 2}` to `tracks` of the output. `duck` makes it step back by so many dB while somebody speaks.
- **409:** the user changed the project meanwhile. Read it again and make your change on top of theirs.
- **422:** the answer says which field is wrong.

Pictures, sounds, camera moves, takes and scenes from HTML are in step 2. Every field of them: [the README](https://github.com/vorniches/cutstorm#projects-made-of-clips).

## 6. Export and check

```bash
curl -s http://localhost:8000/api/projects/<id>/exports -H 'Content-Type: application/json' -d '{}'
curl -s 'http://localhost:8000/api/exports?project_id=<id>'
curl -s -o moment.mp4 'http://localhost:8000/api/projects/<id>/download?output=<output id>'
```

Ask the second one until `state` is `done` or `error`. `{"format": "gif"}` in the first one makes a GIF.

Before you say it is ready, look at the first frame, the last frame and one with captions. Check that nobody's face is cut off and that the names in the captions are spelled right. `PUT /api/media/<id>/transcript` with `{"segments": [...]}` corrects words.

## 7. Hand it over

Give the user the file and the link to the project: `http://localhost:8000/?project=<id>`. There they can cut, reword and restyle by hand, also on their phone. Read the project again before your next change, so that theirs stays.

The watermark is on by default. Only the user can turn it off, in Settings of the editor. The API refuses.
