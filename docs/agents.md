# Cut/Storm for agents

How to make a video without opening the editor. This page goes from a link to a finished clip: take the video in, find the edges, make the clip, export, download. To begin with a script instead, before anything is recorded, see [From a script](#from-a-script). Every step is one request. The address below is that of a server on the same computer.

The person can open the project at any time under `http://localhost:8000/?project=<id>` and go on from there. The [README](../README.md#projects-api) describes everything else a project can hold.

## 1. See what the server can do

```bash
curl -s http://localhost:8000/health
```

```json
{"status": "ok", "tools": {"ffmpeg": "7.1.1", "yt_dlp": "2026.12.12", "javascript": "deno 2.9.10"}}
```

A tool that is missing is `null`. Without `yt_dlp` nothing can be imported by its link (503). Without `javascript` some formats of YouTube may be missing.

## 2. Take the video in

By its link, only the part that is needed:

```bash
curl -s http://localhost:8000/api/fetch-url -H 'Content-Type: application/json' \
  -d '{"url": "https://www.youtube.com/watch?v=aqz-KE-bpKQ", "start_sec": 200, "end_sec": 230, "generate_subs": false}'
```

```json
{"video_id": "3b8c7ad78370263e", "duration": 30.016, "width": 1920, "height": 1080, "status": "done", "source_start_sec": 200.0}
```

- The answer comes when the download is finished.
- A time in the new file plus `source_start_sec` is the time in the original. The streams are copied, not encoded again.
- The longest part is `MAX_FETCH_SEC`, 900 seconds by default. Longer ones are refused with 413. Without `start_sec` and `end_sec` the whole video counts.
- `video_id` is the id of the file and of the project that was made for it. With `"as_media": true` there is no project, only a file to use in another one.
- `generate_subs` starts the recognition of speech at once, in the `language` of the request.

A file from the disk goes to `POST /api/projects`, as the README describes.

## 3. Find the edges

```bash
curl -s 'http://localhost:8000/api/media/3b8c7ad78370263e/cuts?from=0&to=30'
```

```json
{"fps": [60, 1], "from": 0.0, "to": 30.0, "cuts": [{"at": 0.116667, "frame": 7, "score": 0.518}, {"at": 1.316667, "frame": 79, "score": 0.634}]}
```

- `at` and `frame` belong to the first frame of the new shot. Use `at` as the `in_sec` of that shot and as the `out_sec` of the one before it.
- `score` says how large the change is, from 0 to 1. `threshold` sets the smallest one, 0.2 by default and 0.1 at the least: cuts in dark scenes score low. Flashes and fast movement can count as a cut, and dissolves are not found, so look at the frames when it matters.
- One request covers at most 900 seconds. `frame` is `null` for a file without a steady frame rate.

For edges in speech use the words: `GET /api/media/<id>` has them in `segments`, each with its `start` and `end`.

## 4. Set the clip

Read the project, change it, send it back with the revision that was read:

```bash
curl -s http://localhost:8000/api/projects/3b8c7ad78370263e
```

```json
{"project": {"id": "3b8c7ad78370263e", "revision": 0, "outputs": [{"id": "3b8c7ad78370263e", "clips": [{"id": "c1", "media_id": "3b8c7ad78370263e", "in_sec": 0.0, "out_sec": 30.016}]}]}, "media": {}}
```

Set `in_sec` to 0.116667 and `out_sec` to 1.316667, and send the whole `project`:

```bash
curl -s -X PUT http://localhost:8000/api/projects/3b8c7ad78370263e -H 'Content-Type: application/json' \
  -d '{"base_revision": 0, "project": {...}}'
```

```json
{"revision": 1, "updated_at": 1798338243.48}
```

409 means that somebody else saved it meanwhile: read it again.

A clip begins with the frame that is on screen at `in_sec`. A moment up to a tenth of a frame before a frame means that frame, so rounding does no harm. A clip has as many frames as fit its length, rounded, and with `out_sec` on a cut it never shows the next shot. All exports and the preview keep to this.

## 5. Export

```bash
curl -s http://localhost:8000/api/projects/3b8c7ad78370263e/exports -H 'Content-Type: application/json' -d '{}'
```

```json
[{"id": "3b8c7ad78370263e", "format": "mp4", "state": "queued", "percent": 0, "error": null}]
```

Ask until the `state` is final:

```bash
curl -s 'http://localhost:8000/api/exports?project_id=3b8c7ad78370263e'
```

| `state` | |
|---|---|
| `queued` | waits for the exports before it |
| `running` | is being rendered, see `percent` |
| `done` | can be downloaded |
| `error` | failed, `error` says why |
| `cancelled` | was stopped |

Exports have a `state`, media have a `status`: `pending`, `done`, `error`, `cancelled`, or `stale` when the server was stopped meanwhile. `stale: true` on an export is something else: the project was changed after it.

## 6. Download

```bash
curl -s -o moment.mp4 'http://localhost:8000/api/projects/3b8c7ad78370263e/download?output=3b8c7ad78370263e'
```

## Words

```bash
curl -s http://localhost:8000/api/media/3b8c7ad78370263e/transcribe -H 'Content-Type: application/json' -d '{"language": "en"}'
```

The answer is `{"started": true}`, or `false` for a file without sound. Ask `GET /api/media/<id>` until its `status` is no longer `pending`. Then `speech` is `found` or `none_found`. It is `null` as long as nobody has listened to the file.

Noise and music can hide words. Send a short part again without the filter that drops everything unlike speech:

```json
{"language": "en", "from_sec": 17, "to_sec": 23, "filter_silence": false}
```

- Times stay those of the file, and words outside the part are kept.
- The filter can be turned off for at most 60 seconds at a time. Without it, the model also hears words that nobody said, often a "Thank you" in silence. Check them against the sound.
- While the file is still `pending`, a part is refused with 409.
- After such a request `speech` tells about all words the file has now.

## From a script

A video can begin before anything is recorded. A line nobody has read yet is silence with words, ready at once:

```bash
curl -s http://localhost:8000/api/live -H 'Content-Type: application/json' \
  -d '{"name": "line 1", "duration": 1.2, "words": [{"text": "Half", "start": 0.1, "end": 0.4}, {"text": "a", "start": 0.45, "end": 0.5}, {"text": "second.", "start": 0.55, "end": 1.0}]}'
```

The same request with a `page`, one HTML file, draws an animated scene. Both answer with the `id` of a media file for a clip or an insert:

| What | Where it goes in the project | Pinned to |
|---|---|---|
| the line | a clip, with the text in its `line` | |
| scenes, pictures, videos | `inserts` of the output | `start` and `end`, each `{"clip", "at"}` |
| sound effects | `effects` of the output | `at`, a `{"clip", "at"}` |
| camera moves | `moves` of the clip | `at`, in seconds |

When the line has been read, `POST /api/match` finds it in the recording and tells where every pinned moment has gone:

```bash
curl -s http://localhost:8000/api/match -H 'Content-Type: application/json' \
  -d '{"line": [...], "recording": [...], "moments": [0.55], "edges": [0, 1.2]}'
```

```json
[{"in_sec": 41.1, "out_sec": 42.2, "score": 1.0, "moments": [{"at": 41.62, "sure": true}], "spelling": []}]
```

There is one entry for each reading. Put `in_sec`, `out_sec` and the new `media_id` into the clip and the moments into what was pinned. In the editor all of this is one click under Takes.

The [skill](../skills/cutstorm/SKILL.md) has the whole way as code that runs, and [a sketch](../site/examples/sketch.html) shows how a page is written. The README describes [live pages](../README.md#live-pages), [takes](../README.md#takes), [inserts and sounds](../README.md#inserts-and-sound-effects) and [moves](../README.md#moves-of-the-frame).

## What is left to the user

The watermark is on by default. Only the user can turn it off, by hand, in Settings of the editor. The API answers 403, and a `watermark` in a project or in an export request is ignored.
