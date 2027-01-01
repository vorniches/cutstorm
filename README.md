<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design-assets/lockup-dark-transparent-960.png">
    <img src="design-assets/lockup-light-transparent-960.png" alt="Cut/Storm" width="480">
  </picture>
</p>

A video editor for AI agents and their humans, from the idea to the export. Your agent draws scenes, builds the timeline, cuts, captions, mixes and exports over a local API. You change anything by hand in the same project, on the computer or on your phone. Self-hosted, in a single Docker container.

<p align="center">
  <img src="docs/editor.jpg" alt="Cut/Storm on a computer and on a phone">
</p>

<p align="center">
  <a href="https://vorniches.github.io/cutstorm/">Website and trailer</a> &nbsp; <a href="skills/cutstorm/SKILL.md">Skill for agents</a> &nbsp; <a href="docs/agents.md">API for agents</a>
</p>

<p align="center">
  <a href="https://youtu.be/Qyn7CWC3Nvo">▶ Watch a demo of an earlier version</a>
</p>

## About

Cut/Storm is a browser-based video editor that an agent can work in as well as you can. A video can begin with nothing but an idea: the agent puts a rough version on the timeline, writes animated scenes, titles and charts as HTML pages, and pins pictures, sounds and camera moves to the words. Any part can be replaced later, by the agent or by hand.

It can also begin with footage. You can drop video files or paste a URL, cut them into clips, put the clips in order, change the aspect ratio or crop them, mix in additional audio tracks, remove pauses, and export finished MP4s. Built into the same pipeline is Whisper-based automatic subtitling with a visual editor for the transcript and caption styles; when you export, ffmpeg burns the subtitles into the video.

Everything — URL download, Whisper transcription, subtitle rendering, ffmpeg encoding — runs inside one Docker container on the host machine. No external APIs are called, no account is required, source material never leaves the machine. All project files live under `./data/` and persist across container rebuilds.

## What you can do with Cut/Storm:

- [x] **Import a video**
    - [x] Drop a file (MP4, MOV, MKV, WebM, AVI, MP3, WAV, M4A, OGG, FLAC, AAC)
    - [x] Paste a URL (YouTube, X/Twitter, Vimeo, TikTok and anything else yt-dlp supports)
    - [x] Take only a part of a long video from its URL (API)
    - [x] Re-upload same file, skip re-processing (content-hash cache)
    - [x] Re-import same URL, skip re-download
    - [x] Several files at once; editing starts while they upload
    - [x] An upload goes on after a lost connection or a closed page
    - [x] HEVC videos (iPhone recordings) play and seek smoothly through an automatic H.264 preview
    - [ ] Batch URL import
    - [ ] Cookies for age-gated / private content
- [x] **Begin with an idea** (with an agent, over the API)
    - [x] A rough version of the whole video, with text and captions
    - [x] Animated scenes, titles and charts from HTML pages, with settings in the editor
    - [x] Pictures, sounds and camera moves pinned to words
- [x] **Transcribe locally**
    - [x] Whisper + WhisperX with word-level alignment
    - [x] Pick model per-upload (tiny / small / large-v3)
    - [x] Pick language or auto-detect (99+ languages)
    - [x] Segments stream live into the UI as Whisper emits them
    - [x] Survives a page reload mid-transcribe
    - [x] Numbers written in digits are timed by how they are spoken, so "4,195,835" stays on screen as long as it is read
    - [x] Known text is timed without recognising it first (API, experimental)
    - [x] CPU by default, CUDA supported
    - [ ] Speaker diarization
- [x] **Edit the transcript**
    - [x] Inline edit text and timestamps
    - [x] Split segment at playhead
    - [x] Delete segment at playhead
    - [x] Undo / redo
- [x] **Style the captions**
    - [x] Font family, size, bold, italic
    - [x] Text colour, outline, shadow, background box
    - [x] Ready looks to start from
    - [x] Display modes: whole phrase, word-by-word, karaoke highlight
    - [x] Drag to reposition, resize by corners
    - [x] Preview is pixel-identical to the export (Chromium render)
- [x] **Cut** one long video into many shorts
    - [x] Mark the parts while the video plays
    - [x] Or pick the sentences you want in the transcript
    - [x] One format and caption style for all of them
- [x] **Join** many small videos into one
    - [x] Drag tiles into order; formats, frame rates and sizes may differ
    - [x] Even out their volume
- [x] **Edit** the clips
    - [x] Timeline with frames and sound: split, trim, copy, delete; hold a clip to move it
    - [x] Aspect presets (source, 9:16, 16:9, 1:1, 4:5), with every clip moved, zoomed or shown whole in the frame
    - [x] Custom crop
    - [x] Remove pauses (threshold + padding)
    - [x] Takes: read a line as often as you like, even in one file, and pick the reading by ear
    - [x] Sound from a separate microphone, put in time with the camera automatically
    - [x] Pictures and videos over the clips, and sound effects, pinned to the words they belong to
    - [x] Mix any number of extra audio tracks (voiceover, music, effects), each with its own volume and its own subtitles
    - [x] Loop a clip for the length of an audio track (Coub-style)
- [x] **Use your phone**
    - [x] Scan a code, and the whole editor is on the phone; the computer stores, transcribes and renders
    - [x] Start on one device, go on on the other
- [x] **Export**
    - [x] MP4 with burned-in subtitles via ffmpeg
    - [x] GIF export with Low / Medium / High quality presets
    - [x] Live progress over WebSocket
    - [x] Hardware H.264 encoding on Apple silicon (native run)
    - [x] One press on a short exports and saves it, in the format chosen last time
    - [x] Several videos in one go, saved one by one or as a ZIP
    - [x] Exports queue up and render one at a time; a running or waiting one can be cancelled
    - [ ] SRT / VTT sidecar download
    - [ ] WebM / ProRes targets
- [x] **Runs anywhere**
    - [x] Single Docker container, one port, and a second one for phones
    - [x] Linux, macOS, Windows — anywhere Docker runs
    - [x] No account, no cloud, no telemetry
    - [x] Data volume-mounted, survives container rebuilds
    - [x] Also runs without Docker (`scripts/run-native.sh`)
- [x] **Script it**
    - [x] Create a ready-to-edit project in one API call: video, audio tracks, preset, subtitles
    - [x] Draw a live HTML page into a clip, words included (API)
    - [x] Find where the shots of a video change (API)
    - [x] Change the settings of a live page and see them in the paused video at once
    - [x] Presets for style, placement and canvas (`shorts`: 9:16 karaoke)

Not in scope: AI clip picking, several people in one project at once, AI avatars or dubbing, more than one track of clips. For those, use Submagic / OpusClip (the first) or Kdenlive / DaVinci Resolve (the last).

## Install

You need [Docker](https://docs.docker.com/get-docker/). Nothing else.

```bash
git clone https://github.com/vorniches/cutstorm.git
cd cutstorm
docker compose up --build
```

Open <http://localhost:8000>.

If you don't want to use git, [download the latest release as a ZIP](https://github.com/vorniches/cutstorm/releases/latest), unzip, open a terminal in that folder, run the same command.

The first build takes 10-20 minutes — it installs ffmpeg, fonts, Playwright Chromium, the Python stack and the frontend. After that, starts take under a minute. Whisper models download on first use and get cached in `./data/models/`.

### Without Docker

You need Python 3.11, Node 20 and ffmpeg 7 or newer on `PATH` (6.1, which Ubuntu 24.04 ships, fails on exports that mix audio). Set up once from the repository root:

```bash
python3.11 -m venv .venv
.venv/bin/pip install -c backend/requirements.lock -e backend
.venv/bin/playwright install chromium
scripts/run-native.sh
```

The script keeps the same layout as the container: data in `./data/`, the curated fonts fetched once into `./data/fonts/`, the frontend built into `frontend/dist/` on the first run. It listens on <http://localhost:8000> (`PORT` changes it).

## On your phone

1. Press **Phone** in the top bar.
2. Point the phone's camera at the code. Both have to be on the same Wi-Fi.

The phone stays paired until you remove it in the same panel, so the page can go on the home screen. Videos upload from its gallery to the computer, and finished ones come back with **Save**. On an iPhone they land in Files; open one there and choose *Save Video* to put it into Photos.

Phones use a port of their own, 8001. It opens when **Phone** is pressed for the first time and serves nothing but paired phones. The editor on port 8000 stays closed to the network.

In Docker the app cannot find out the address of your computer, so tell it:

```bash
PHONE_HOST=192.168.1.20 docker compose up
```

**The connection is plain HTTP.** Somebody who can listen to the traffic of the same Wi-Fi could read it, the key of the phone included. Use it at home, not on a public network.

If the page does not open on the phone: allow incoming connections for Python (or Docker) in the computer's firewall, try the other address the panel offers, and stay away from guest networks, which often keep devices apart. The computer has to stay awake; on a Mac Cut/Storm sees to that while the lid is open.

## Projects API

**Agents:** [docs/agents.md](docs/agents.md) goes from a link to a finished clip, one request at a time.

Another program can hand Cut/Storm a finished cut and get a project back that is ready for subtitle review and export. `POST /api/projects` takes a multipart form:

- `video`: the video file;
- `tracks`: zero or more extra audio files (voice, effects, music);
- `manifest`: JSON describing them.

```json
{
  "name": "my-short",
  "preset": "shorts",
  "language": "en",
  "subtitles": "voice",
  "source_volume": 0,
  "tracks": [{"role": "voice", "volume": 1}, {"role": "music", "volume": 0.6}]
}
```

`tracks` has one entry per uploaded track, in order. `subtitles` names the track the subtitles come from (`"source"` for the video's own audio, `null` for none); they are transcribed from it, or taken as they are from an optional `segments` list (`[{start, end, text, words: [{start, end, text}]}]`). The answer carries `video_id` and `url`; `/?project=<video_id>` opens the project in the editor.

`GET /api/presets` lists the presets. `shorts` is 9:16 with karaoke in chunks of three words, Anton 78 bold.

### Projects made of clips

`GET /api/projects/<id>` gives the whole project: its sources, and its outputs, each a list of clips (`media_id`, `in_sec`, `out_sec`). Change it and send it back with `PUT /api/projects/<id>` as `{"base_revision": <the revision you read>, "project": {...}}`; if somebody else saved in between, the answer is 409.

`POST /api/projects/<id>/exports` renders the saved project, `{"outputs": [...]}` picks some of its videos. It answers at once; `GET /api/exports?project_id=<id>` tells how far they are, `GET /api/projects/<id>/download?output=<id>` fetches one, and without `output` all of them in a ZIP.

### Live pages

A clip can be an HTML page instead of a recorded file: a talking avatar, a chart that builds up, a title. `POST /api/live` draws it frame by frame into a video without sound: a 1280x720 draft for the editor, and the full 1920x1080 when it is exported.

```json
{"name": "host", "page": "<!doctype html>...", "values": {"shot": "close"}}
```

The page is one HTML file that sets `window.clip`:

```js
window.clip = {
  // Optional. A setting missing from `values` takes its `value`.
  settings: [{ id: "shot", type: "choice", label: "Shot", options: ["main", "close"], value: "main" }],
  // Resolves when fonts and textures are ready. `fps` (30) and `words` may be left out.
  async open(values) { return { duration: 4.2, fps: 30, words: [{ start: 0, end: 0.4, text: "Hello," }] }; },
  // Draws the moment `t`. The same `t` always gives the same picture.
  async draw(t) {},
  // Optional: the element that holds the whole picture. Without it the page is photographed.
  canvas: document.querySelector("canvas"),
  // Optional: what the page does not draw can be seen through.
  alpha: true,
};
```

The page fills its window, whatever the size: 1280x720 for the draft and in the editor, 1920x1080 for the export. In a project it always counts as 1920x1080.

With `alpha: true` the page must leave its background empty. As a clip it lies on the background colour of the video; as an insert it lies on the clips, in the editor and in the export. The media says so in `alpha`. Uploaded videos with transparency, such as ProRes 4444, work the same way. Safari and iPhones need a copy of their own for it, which only a Mac can make: from a server in Docker they see such files without transparency.

It runs without network, without storage and apart from Cut/Storm: images, fonts and data have to be inside the file.

The answer comes at once and has the `id` of the media. The page is drawn in the same queue as the exports; `GET /api/media/<id>` tells how far it is (`status`, `percent`), or why it failed (`error`). Once `status` is `done` it is a video like any other: add it to the `sources` of a project and use it in clips. The words become its transcript. The same page with the same values is not drawn again, and `POST /api/export/<id>/cancel` stops a drawing.

An export draws the pages that are only there as drafts first, and says so in its `stage`. The full-size file is kept, so the next export does not draw them again.

In Edit, a clip made from a page has a Page panel with the `settings` of the page:

| `type`   | Fields                | In the panel          |
| -------- | --------------------- | --------------------- |
| `choice` | `options`, a list of texts | Buttons, or a list |
| `number` | `min`, `max`, `step`  | A slider              |
| `text`   |                       | A text field          |

Other types can only be set through the API. While the video is paused, the page itself is shown in place of the file, so a change is visible at once. The new draft is made in the background and then takes the place of the old one in that clip, as one step of undo. A clip that showed the whole page follows its new length, a trimmed one keeps its edges. Phones show the file only.

A page used as an insert has the same settings: choose the insert and press "Settings of the page".

`POST /api/media/<id>/live` with `{"values": {"shot": "main"}}` does the same drawing without the page being sent again: the values it does not name stay, and the answer is the new media. `GET /api/media/<id>` has the page's `settings` and `values` in `live`.

Progress and errors are kept until the server restarts; after that an unfinished page answers 404, send it again. A file that no project uses is deleted after a day.

For a recording that does not exist yet, send its length and words instead of a page: `{"name": "line 4", "duration": 2.5, "words": [...]}` gives silence with a transcript, ready at once.

### Takes

A clip can have other recordings to choose from. In Edit, the Takes panel looks for the words of the clip in every file of the project and lists each reading it finds; a click puts that reading in the place of the clip and plays it. What follows moves along, the frame and the volume stay.

What is pinned to the clip goes to the same words of the new reading. A word that was heard otherwise is still the same place, and the edges of one take are the edges of the other. Only when a word is missing is the place a guess, marked "check". It remembers where it was in `was`, so going back to the old take puts it there again.

`line` of a clip is what should be said in it, spelled as it should be: `{"id": "c4", "line": "We still don't know who Jia Tan is.", ...}`. Takes are then looked for by this text, and a name that was recognised wrongly gets its spelling in the captions when the take is chosen. Words that were said otherwise stay as they were said. A clip made from a live page has its text from the page. It can be read and changed in the Takes panel under "What should be said".

A recording can be laid where another picture was, so that a face takes the place of an avatar. "Fit this recording to the frame" in the Takes panel shows the other picture through the video; drag and resize until they match. It is kept once for the whole file, in `fit` of its source: `x` and `y` in widths and heights of the picture, `scale` around its middle. A clip or a take can have a `fit` of its own instead. Frames and moves lie on top of it.

In the project file the reading in use is the clip itself, and the others are its `takes`:

```json
{"id": "c4", "media_id": "<placeholder>", "in_sec": 0, "out_sec": 7.4,
 "takes": [{"media_id": "<recording>", "in_sec": 41.1, "out_sec": 49.0}]}
```

Every file named there has to be in the `sources` of the project. Splitting a clip drops its `takes`, since they are of the whole line; the panel finds them again for each part.

`POST /api/match` does the search. It gets words, as `GET /api/media/<id>` has them in `segments`, and moments of the line that should be found in the readings:

```json
{"line": [{"start": 0, "end": 0.4, "text": "Half"}], "recording": [], "moments": [0.2],
 "text": "Half a second.", "edges": [0, 2.5], "into": [41.1, 43.9]}
```

The last three may be left out. `text` is what should be said: the search goes by it, and words are compared by their sound too. `edges` are `in_sec` and `out_sec` of the clip as it is now, and `into` those of the take it gets, when it is already chosen: moments at an edge then go to the edge.

The answer is a list of readings in the order of the recording: `in_sec`, `out_sec`, `score` (1 when all words are the same) and `moments`, each with `at`, its time in the recording, and `sure`, false when the word at that moment is missing there. `spelling` lists the words that `text` spells otherwise: `start` and `end` in the recording and the `words` to put there with `PUT /api/media/<id>/transcript`. Words are matched as one sequence, so a phrase that comes twice in a line is not mixed up.

When the text of a recording is known, `POST /api/media/<id>/transcribe` takes it as `text`, with a `language`. It works as described in "Timing a known text".

### A separate microphone

In Edit, open Sound and add the recording of the microphone to the video of the camera. The two are matched by the rhythm of their loudness, and the camera's own sound is switched off. If they do not clearly belong together, both stay on and the start can be set by hand. The clocks of two devices drift apart in very long recordings; this is not corrected.

Through the API: upload the sound to `POST /api/extra-audio`, ask `POST /api/media/<id>/microphone` with `{"track": "<extra_audio_id>"}` for its `offset` and whether it is `sure`, then put it into the source:

```json
{"media_id": "<camera>", "volume": 0, "linked_tracks": [{"id": "<extra_audio_id>", "offset": -1.31, "volume": 1}]}
```

A time of the video plus `offset` is the same moment of the track. The words of a linked track in `track_segments` are in the time of the video.

### Inserts and sound effects

A picture or a video can lie over the clips, and a short sound can be heard at a moment. In Edit, open Inserts, put the playhead on a word and add the file. Drag it along the strip, pull its ends, and drag it over the video to move it.

An insert is pinned to a moment of a clip, not to a time of the finished video. Trimming, splitting and moving clips leave it on its words. When the clip gets another take, or its live page gets another text, the insert goes to the same words there. If a word is not said in the new take, the place is a guess and the insert is marked "check". When its words are cut away, it is not seen until they come back.

In the project file they belong to an output, next to its `clips`:

```json
{
  "inserts": [{
    "id": "i1", "media_id": "<picture or video>", "name": "The letter",
    "start": {"clip": "c4", "at": 12.4}, "end": {"clip": "c5", "at": 3.1},
    "mode": "fit", "size": 1, "x": 50, "y": 50, "backdrop": true, "in_sec": 0, "volume": 0
  }],
  "effects": [{"id": "e1", "track_id": "<extra_audio_id>", "at": {"clip": "c4", "at": 12.4}, "lead": 0.32, "volume": 1}]
}
```

- `at` is a time in the file of the clip, like its `in_sec`.
- `end` is a moment too, or a number of seconds, or `"next"`: until the next insert starts, or the video ends. An end that is gone or comes before the start counts as the end of the clip the insert starts in.
- `size` 1 fits the whole picture into the frame (`"fit"`) or fills the frame (`"fill"`). `x` and `y` go from 0 (left, top) to 100 (right, bottom).
- `backdrop` hides the clips around the picture. A video starts at `in_sec`, is silent unless it has a `volume`, and holds its last frame if it is too short.
- Where inserts overlap, the one that starts later is on top. Captions are above all of them.
- An effect starts `lead` seconds before its moment, so that the hit of the sound falls on it. The editor finds the loudest place by itself.

Pictures are sent to `POST /api/pictures` (form field `file`), videos are uploaded like any other, a live page can be an insert as well, and sounds go to `POST /api/extra-audio`. Files used only as inserts need not be in `sources`. A clip that repeats for the length of a sound cannot have inserts.

An insert can also come and go in motion. In the panel, choose how it arrives and leaves, and by how much it grows while it is seen:

```json
{"enter": {"kind": "fly", "side": "right", "duration": 0.4}, "leave": {"kind": "fade", "duration": 0.4}, "push": 0.05}
```

- `kind` is `"fade"`, `"fly"` (from or to a `side`: `"left"`, `"right"`, `"top"`, `"bottom"`) or `"zoom"`. `null` is a hard cut.
- `start` is when the insert has arrived, and `end` is when it begins to leave. The motions lie outside of the two, so a sound on `start` falls on the landing.
- `push` 0.05 makes it grow by 5 % from its first frame to its last.

### Settings

The button at the top, on the start page and inside a project, opens the choices that all projects share: the watermark, the format of exports, how pauses are removed, and the look of new projects. On a phone it is on the start page and under Export.

The watermark is on until the user turns it off there, by hand. It is not a part of a project: the API refuses to change it, and a `watermark` in a project or in an export request is ignored. `GET /api/settings` shows whether it is on.

### Playing

Stop goes back to where playing was started, and a second press to the beginning. The buttons beside it go from cut to cut. The menu on the right plays at up to twice the speed without raising voices, and repeats the clip or two seconds on both sides of the nearest cut while you work on it. The button beside it repeats the whole video, and its end goes on into its beginning without a gap: that is how a loop is checked. The volume and the switch next to it are only for listening: nothing of that is in the export. The level above the slider is that of the video itself, and it turns red when the sound is too loud for a file. The "?" at the top lists the keys.

### Music, voice and loudness

"Add music or voice" in the Sound panel puts a sound under the whole video. Set to Music, it steps back while somebody speaks. "Start here" and "End here" pin its ends to the clips at the playhead, so it stays with them when others are cut. It can fade, skip its beginning, and begin again when it is over. On the strip a sound is a bar: drag it to move it, and its edges to cut it. "Again here" lays the same one a second time. Beside every volume are two buttons: one mutes the sound, in the export too, and the other plays nothing else until it is pressed again. "Clean the voice" makes a new recording with less noise and rumble, even in level, in time with the old one. The old one is kept, and the switch brings it back. "Loudness for YouTube" brings the export to -14 LUFS with peaks below -1 dBTP; the editor keeps playing at its own level.

Apart from that, the editor plays the same samples with the same gains as the export. A test compares the two.

Through the API, all of it is in `tracks` and `loudness` of an output:

```json
{"loudness": -14,
 "tracks": [{"id": "<extra_audio_id>", "duration": 180.5, "volume": 0.5, "role": "music", "duck": 12,
             "start": {"clip": "c2", "at": 1.0}, "end": 95.5, "in_sec": 0, "loop": true, "fade_in": 1.5, "fade_out": 2.5}]}
```

`start` and `end` are a moment of a clip or seconds of the output. Without them the sound begins with the video and goes on until one of the two is over. `duck` says by how many dB it steps back. Clips always count as a voice when they are heard; a sound under the output does with `"role": "voice"`. A track with nothing but a `volume` is mixed in as before.

`id` is the file. The same one can be in `tracks` more than once: the later ones have a `key`, 16 hexadecimal digits that are unique in the output. Where it is missing, the server adds one. `"muted": true` on a track, and `"source_muted": true` on the output for the sound of the clips, silence them without touching their volumes. The `track_segments` of a track are in the time of its file, and its captions go where it is heard.

`GET /api/sound/<id>` tells for a media file or an added sound when somebody speaks (`voice`) and its `loudness`. `POST /api/sound/<id>/clean` cleans a voice and answers with a new `extra_audio_id`. Put that into the track as its `id`, and the old one as `raw`. For the sound of the video itself, add it to `linked_tracks` with `"raw": "source"` and set the `volume` of the source to 0.

### Moves of the frame

The frame of a clip can move: a punch in on a word, a slow push, a jump back. In Edit, open Frame, put the playhead on a word and choose Punch in, Slow push or New move. Zoom and place then set where the move arrives. Moves have a row of their own on the strip, and a sound on the start or the end of one goes along when it is dragged. Like inserts, they go to the same words when the clip gets another take.

```json
{"id": "c4", "media_id": "…", "in_sec": 10, "out_sec": 30, "frame": null, "moves": [
  {"id": "m1", "at": 12.4, "duration": 0.45, "curve": "smooth", "frame": {"mode": "fill", "x": 40, "y": 30, "zoom": 1.4}},
  {"id": "m2", "at": 15, "duration": "next", "curve": "linear", "frame": {"mode": "fill", "x": 40, "y": 30, "zoom": 1.48}}
]}
```

- `at` is when the move begins, as a time in the file of the clip. It starts from wherever the frame is at that moment and ends at its own `frame`.
- `duration` is in seconds. 0 is a jump, and `"next"` lasts until the next move begins, or the clip ends.
- `curve` is `"smooth"`, `"out"` (a fast start) or `"linear"`.
- Moves before `in_sec` have already happened. Both parts of a split clip keep all of them, so the cut is not seen.

A clip with moves is drawn with a precision of parts of a pixel, which takes longer to export. The other clips are exported as fast as before.

### Timing a known text

When the words of a recording are known, for example a voice-over read from a script, they can be timed without transcribing. Upload the recording to `POST /api/extra-audio` (form field `file`), then call `POST /api/transcribe-extra` with the form fields:

- `extra_audio_id`: the id from the upload;
- `language`: a language code such as `en` (`auto` always transcribes);
- `text`: what the recording should say.

The alignment model times the text and roughly checks that it was the text that was read. If the reader left it, or the recording is longer than 30 seconds, Whisper transcribes as usual. The answer has the same `segments` either way.

This is experimental: the check is tuned on English takes by a single speaker, and a single short word swapped for another can go unnoticed.

## Configuration

Environment variables (see `docker-compose.yml`):

| Variable              | Default      | Meaning                                                         |
| --------------------- | ------------ | --------------------------------------------------------------- |
| `WHISPER_MODEL`       | `large-v3`   | Default model. Overridden per-upload from the UI.               |
| `WHISPER_COMPUTE`     | `int8`       | CTranslate2 compute type (`int8`, `int8_float16`, `float16`).   |
| `WHISPER_DEVICE`      | `cpu`        | `cpu` or `cuda`. CUDA needs nvidia-container-toolkit on host.   |
| `WHISPERX_SKIP_ALIGN` | `0`          | `1` skips wav2vec2 alignment (faster, coarser word timing).     |
| `MAX_FETCH_SEC`       | `900`        | Max duration for URL import, of the video or of the part that is asked for. Longer → 413. |
| `MAX_UPLOAD_BYTES`    | `2147483648` | Max upload size (2 GB default).                                 |
| `EXPORT_KEEP_DAYS`    | `7`          | Days before an exported file is deleted; `0` keeps them. Projects stay. |
| `ALLOWED_HOSTS`       | empty        | Extra host names the app is opened under, comma-separated.      |
| `BIND`                | `127.0.0.1`  | Address Docker publishes the port on.                           |
| `PHONE_HOST`          | empty        | Address of this computer for phones. Needed in Docker only.     |
| `PHONE_PORT`          | `8001`       | Port for phones.                                                |

Data layout:

```
./data/
├── uploads/    # source videos, light copies for previews and phones, per-video meta.json
├── outputs/    # rendered MP4s and GIFs, timeline thumbnails
├── projects/   # one JSON file per project: its clips, formats, captions
├── models/     # cached Whisper + wav2vec2 weights
├── settings.json # export format and the look new projects start with
└── phones.json # paired phones
```

All of it is volume-mounted and persists across container rebuilds.

## Architecture

One container, two parts:
- FastAPI backend in `backend/app/` — upload, yt-dlp, Whisper, ffmpeg, WebSocket progress
- React + Vite frontend in `frontend/src/` — `project/` holds the editing itself (operations, time, player, saving), `editor/` the screens, the same ones for a phone and a wide window

A project is a list of outputs, and an output is a list of clips: parts of source videos. Captions belong to the source, so a clip carries its words wherever it goes. `backend/app/timeline.py` and `frontend/src/project/timeline.ts` turn clips into frames by the same rules, tested against the same cases.

Subtitle rendering goes through headless Chromium: Playwright takes one picture of every distinct state of the overlay (a phrase, or an active word in it), ffmpeg composites them onto the source video frame by frame. The preview and the export use the same renderer, so what you see in the browser is what you get in the MP4.

Progress flows over `/ws/progress/{job_id}`. Long operations (download, transcribe, encode) push `{phase, percent}` messages; the frontend drives the progress bar from them. Transcription state is persisted to `meta.json` incrementally, so a page reload mid-run can reconnect to the same job and catch up on any missed segments.

## FAQ

**How is this different from CapCut / Submagic / OpusClip?**
They're cloud SaaS — faster to set up and more polished, but your footage goes to their servers and you pay a monthly subscription for any real use. Cut/Storm runs locally, has no account, and costs nothing beyond electricity.

**How is this different from Kdenlive / DaVinci Resolve?**
Those are full NLEs with timelines, layers, keyframes, and colour grading. Cut/Storm has one row of clips, with captions, inserts and sound that follow it. If you need more than that, use an NLE.

**Does Whisper really run on my machine?**
Yes. Models download from Hugging Face on first use and live in `./data/models/`. After that you can run without internet access.

**How accurate is transcription?**
`large-v3` with WhisperX alignment is within noise of commercial transcription services for most languages. `tiny` is rough but 20× faster — useful for scaffolding during editing.

**Why does the first build take so long?**
It pulls the base image, installs ffmpeg, downloads Playwright's Chromium (~200 MB), installs faster-whisper + WhisperX, and builds the frontend. Around 2 GB of layers when totalled. Subsequent builds only rebuild changed layers.

**Can I run this on GPU?**
Yes. Set `WHISPER_DEVICE=cuda` in `docker-compose.yml` and run `docker compose --gpus all up`. You need [nvidia-container-toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/) on the host.

**Can I expose this on my LAN / internet?**
For your own phone use [the Phone button](#on-your-phone). The editor itself has no auth, so by default Docker publishes it on this machine only. `BIND=0.0.0.0 docker compose up` opens it to the network. Put a reverse proxy (Caddy, Traefik) with basic auth in front, and list the host name you open it under in `ALLOWED_HOSTS` (plain IP addresses need no listing): requests under unknown names, or sent by pages of other sites, are refused. Also add a rate limit on `/api/fetch-url` so randos can't use your machine as a free downloader.

## Contributing

Issues and PRs welcome. Open an issue first for non-trivial changes.

Backend tests:
```bash
docker exec -w /app cutstorm-app-1 pytest tests/ -v
# or, without Docker:
cd backend && ../.venv/bin/python -m pytest tests/
```

Browser tests, on a server and data of their own:
```bash
cd frontend && npm run build && PYTHON=../.venv/bin/python npx playwright test
```

## License

MIT. For personal editing; respect each platform's Terms of Service when importing from a URL.

## Credits

- [OpenAI Whisper](https://github.com/openai/whisper) / [faster-whisper](https://github.com/SYSTRAN/faster-whisper) / [WhisperX](https://github.com/m-bain/whisperX) — transcription
- [yt-dlp](https://github.com/yt-dlp/yt-dlp) — URL import
- [ffmpeg](https://ffmpeg.org) — video processing
- [Playwright](https://playwright.dev) — subtitle rendering
