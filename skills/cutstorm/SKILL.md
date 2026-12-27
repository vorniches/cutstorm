---
name: cutstorm
description: Edit real video on the user's own computer with Cut/Storm, a free open-source editor that agents drive over a local HTTP API and people open in the browser. Use when the user wants to cut a moment or a clip out of a YouTube link or a video file, make vertical Shorts, Reels or TikToks from a long video, add karaoke captions or subtitles, find where shots change, remove pauses, join clips, lay music under a voice, put pictures over a video, or export an MP4 or GIF. The user can open the same project, change it by hand and hand it back.
license: MIT
compatibility: Needs Docker, or Python 3.11 with Node 20 and ffmpeg 7. macOS, Linux or Windows. Runs locally, without an account or an API key.
metadata:
  homepage: https://github.com/vorniches/cutstorm
---

# Cut/Storm

You do the cutting, the user looks and corrects. Cut/Storm is a server on the user's computer. You talk to its API at `http://localhost:8000`, the user has the editor at the same address, and both work on the same project.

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

## 2. Take the video in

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
- **The same file sent to `/api/projects` again starts its project anew, and the edits in it are gone.** If the project exists, change it (step 4).
- Always give `language`. `fetch-url` takes `null` for finding it out.
- From a link, the time in the original is the time in the file plus `source_start_sec`. The longest part is 900 seconds.

## 3. Read the video before you cut

- **Words:** ask `GET /api/media/<id>` until `status` is `done`. `segments` have the words with `start` and `end`. `speech: "none_found"` means that nothing was heard.
- **Shots:** `GET /api/media/<id>/cuts?from=0&to=30` tells the first frame of every new shot in `at`.
- **Picture:** look at frames yourself when the user describes what is seen: `ffmpeg -ss <time> -i <file> -frames:v 1 frame.png`, with the file from `GET /api/video/<id>`.

Cut speech between words, not in them, with a little air: about 0.1 s before the first word and 0.2 s after the last. Cut pictures exactly at an `at`.

## 4. Make the cut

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

Pictures over the clips, sound effects, moves of the frame, takes, animated HTML pages as clips: see [the README](https://github.com/vorniches/cutstorm#projects-made-of-clips).

## 5. Export and check

```bash
curl -s http://localhost:8000/api/projects/<id>/exports -H 'Content-Type: application/json' -d '{}'
curl -s 'http://localhost:8000/api/exports?project_id=<id>'
curl -s -o moment.mp4 'http://localhost:8000/api/projects/<id>/download?output=<output id>'
```

Ask the second one until `state` is `done` or `error`. `{"format": "gif"}` in the first one makes a GIF.

Before you say it is ready, look at the first frame, the last frame and one with captions. Check that nobody's face is cut off and that the names in the captions are spelled right. `PUT /api/media/<id>/transcript` with `{"segments": [...]}` corrects words.

## 6. Hand it over

Give the user the file and the link to the project: `http://localhost:8000/?project=<id>`. There they can cut, reword and restyle by hand, also on their phone. Read the project again before your next change, so that theirs stays.

The watermark is on by default. Only the user can turn it off, in Settings of the editor. The API refuses.
