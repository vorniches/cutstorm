# Clips and the phone editor: implementation plan

Status: all four phases are built. Left to check by hand, because it needs the real things:
pairing and the whole path on an iPhone and an Android phone, and Docker with `PHONE_HOST`.
In automatic tests the phone is Chromium with touch, and WebKit, the engine of iPhones.
Written against `master` at `bebd002`.

## Goal

Cut/Storm runs on the desktop. You scan a QR code with a phone and get a complete
mobile editor in the phone's browser. The desktop is the phone's personal server: it
stores the files, recognises speech and renders. There is no cloud, account or app to
install.

Two jobs have to be easy on both devices:

- **Cut**: turn one long video into many short ones and export them together.
- **Join**: put many short clips together into one video.

The audience is somebody who posts to Instagram, TikTok or YouTube Shorts and has used
CapCut, not a professional editor.

### Out of scope

- A phone as a remote control for the desktop screen.
- A public link or a hosted version.
- Rendering in the browser. The desktop always renders.
- Several picture tracks, keyframes, an effects library, AI clip picking.
- Two people editing one project at the same time.

## What stands in the way today

| Today | Where | Needed |
|---|---|---|
| A project is one media file with one in/out range, and its id is the hash of that file | `models.py` `ProjectState`, `storage.py` `meta_path` | A project with several sources and several output videos |
| An export is named after the source, so a second cut overwrites the first | `storage.py` `output_path` | One file per output video |
| Split and Delete act on subtitles only | `store.ts` `splitAtCurrent`, `deleteCurrent` | Split and Delete act on clips |
| A new upload cancels transcriptions of other videos | `ingest.py` `_cancel_transcribes` | A transcription queue |
| An export lives as long as its HTTP request, and its result is the response | `routes_export.py` `api_export` | Export jobs that a phone can leave and come back to |
| An upload is one request, up to 2 GB | `ingest.py` `receive_upload` | Uploads in parts that survive a lost connection |
| A light playback copy is made only for HEVC | `ingest.py` `_ensure_preview` | A light copy for phones |
| 40 thumbnails cover the whole video | `Timeline.tsx`, `thumbnails.py` | A film strip that can be zoomed |
| No login, and the server listens on this computer only | `run-native.sh`, `docker-compose.yml`, `security.py` | Paired phones get in, everybody else stays out |
| At 390x844 the preview shrinks to 11x19 px and the panels overlap | `styles.css`, `max-width: 720px` | A separate phone layout |

What is reused as it is: transcription with word timings, the caption overlay and its
Chromium renderer, styles and presets, canvas and crop, extra audio tracks, the export
queue, undo, and autosave with retries.

## The model

One model covers both jobs. **A project has sources and output videos, and every output
video is a list of clips.** Cutting makes many outputs of one clip each. Joining makes
one output of many clips.

```
Project
  version: 2
  id, name, revision, updated_at
  sources: [Source]
  outputs: [Output]

Source
  media_id                     file in uploads/, named by its hash as today
  name
  linked_tracks: [Track]       sound recorded for this video (voice, fx, ambience)

Output
  id                           16 hex characters, also the name of the exported file
  name
  clips: [Clip]
  canvas                       format and background
  captions                     on/off, style, position, size, which track they come from
  tracks: [Track]              sound laid under the whole output (music)
  source_volume, loop, watermark

Clip
  id, media_id
  in_sec, out_sec              in source time
  volume
  frame                        how the source sits in the canvas: anchor or custom crop

Track
  id, name, duration, volume
```

### Rules

1. **Captions are kept in source time.** The transcript belongs to the media file, as
   now. A clip shows the words inside its range. Moving, copying or trimming a clip can
   therefore never put captions out of step, and a typo is corrected once for every short
   made from that source.
2. **A word belongs to one clip.** When two neighbouring clips continue the same source,
   a word on the cut goes to the clip that holds more of it. `splitAtCurrent` already
   uses this rule. At the outer edges of an output the current behaviour stays.
3. **Linked tracks are cut together with their video.** Deleting three seconds of a
   voiced short removes the same three seconds of voice, fx and ambience, together with
   their captions. Tracks of an output start at its beginning and are not cut.
4. **Clips have no gaps.** Deleting one closes the space. There is one picture track.
5. **Clip edges fall on frames of the output**, so picture, sound and captions add up to
   the same length however many clips there are.

### Storage

- Projects live in `data/projects/<project_id>.json`, written with `atomic_write_text`.
- `uploads/<media_id>.json` remains the description and transcript of a media file.
- Exports are `outputs/<output_id>.mp4` and `.gif`. The names keep the present form, so
  the weekly clean-up works on them after one change: a file has an owner when its id is
  an output of some project, not when a media file has that id.
- A media file or audio track is deleted only when no project uses it.

### Existing projects

A project from before opens as a project with one source, one output and one clip.

- Its project id and output id are the old `video_id`, so `/?project=<video_id>` links
  keep working. New projects get random ids.
- It is converted when first opened or changed. The old `project` object stays in the
  media description, so an older version of Cut/Storm can still open it.
- An extra track becomes a linked track when the trim starts at zero, loop is off and the
  track is as long as the video to within half a second. This is what the shorts pipeline
  creates. All other tracks become tracks of the output, which start at its beginning as
  they do now.

### Existing API

`~/videos/shorts/scripts/lib/cutstorm.js` creates projects, reads them back and exports
them. These calls must go on working:

| Call | Behaviour |
|---|---|
| `POST /api/projects` | Same request and response. Uploaded tracks become linked tracks. Creating the project again from the same video starts it clean, as now |
| `GET /api/transcripts/{id}` | Same response, built from the new project while it has one output with one clip. Otherwise `409` with a message naming the new export call |
| `PUT /api/transcripts/{id}` | Same request, applied to the single clip. Same `409` |
| `DELETE /api/transcripts/{id}` | Also removes the project file and its exports |
| `POST /api/export`, `GET /api/download/{id}` | Unchanged |
| `/api/extra-audio`, `/api/transcribe-extra` | Unchanged |

The pipeline then moves to `POST /api/projects/{id}/exports`, which renders the saved
project. Without that move, `npm run short <id> -- --export-existing` would stop working
for any short that was split in the editor.

## Phase 1. Projects with clips, and their export

No visible change. The present editor goes on working through the calls above.

### Backend

- `projects.py`: the model, load, save, conversion of old projects.
- `timeline.py`: pure functions. Output length, source time to output time and back,
  captions of an output, frame-exact clip edges.
- `routes_projects.py`: list, read, save, delete. A save names the `revision` it was based
  on. If the project has changed since, the answer is `409` and nothing is written.
- `routes_export.py`:
  - `POST /api/projects/{id}/exports` with `{outputs: [...], format}` queues one job per
    output and answers at once;
  - `GET /api/exports` lists jobs with state, percent and error;
  - `DELETE /api/exports/{job_id}` cancels one;
  - progress goes over the existing WebSocket;
  - `GET /api/projects/{id}/download` sends one file, or a ZIP without compression.
- `export_jobs.py`: jobs are kept per output, so exporting the second short does not
  cancel the first.
- `ingest.py`: transcriptions wait in a queue, one at a time. Uploading a second file no
  longer cancels the first. Deleting media still cancels its own.

### Rendering

- An output with one clip takes today's path. That keeps the fast copy, loop, audio-only
  projects and the exact result of existing projects.
- An output with several clips opens each clip as its own ffmpeg input (`-ss`, `-t`),
  brings it to the format of the output, then joins them with the `concat` filter:
  - picture: the clip's crop, output size, square pixels, one frame rate, `yuv420p`;
  - sound: 48 kHz stereo, with silence for a clip that has none;
  - frame rate: the highest among the clips, at most 60.
- The caption overlay, the extra tracks and the watermark are added to the joined picture,
  as they are now to a single one.
- Loop is offered for outputs with one clip.
- iPhones record HDR by default, and nothing converts it today. HDR clips are converted to
  SDR in exports and in light copies. Check that the ffmpeg builds in use have the filters
  for this (`zscale`, `tonemap`), in Docker and on macOS.

### Done when

- Every project in `data/uploads` opens and converts, checked on a copy of the folder.
- For ten converted projects, the export through the new call has the same frames and
  sound as the export through the old one.
- One export joins a 30 fps portrait phone video, a 60 fps landscape one, a silent GIF
  and an HDR clip. Picture, sound and captions are in step at the last clip.
- An output of 60 clips from one source renders, and its length is right to one frame.
- Five outputs of one source give five files. Cancelling the third leaves the others.
- `npm run short <id>` and `-- --export-existing` give a correct MP4.
- The present backend and browser tests pass without changes to what they expect.

## Phase 2. The phone gets in

### How it works for the user

1. Press **Phone** in the top bar. A panel shows a QR code and the paired phones.
2. Scan it with the phone's camera. Cut/Storm opens in the browser, already paired.
3. The phone stays paired until it is removed in the panel.

### Address

- Phones use a second port, 8001. The first one stays closed to the network. **The port
  decides what is asked for, not the caller's address**: in Docker the desktop browser
  does not look local to the server either.
- Native run: port 8001 opens when **Phone** is pressed for the first time and at start-up
  while any phone is paired. Docker: the port is published in `docker-compose.yml`, and
  the app answers on it only after **Phone** was pressed.
- On macOS the code carries the computer's `.local` name, because its IP address changes
  and would break the pairing and the home screen icon. The panel can switch to the IP
  address for phones or networks where the name does not work.
- A container cannot find out the computer's address. In Docker the panel uses
  `PHONE_HOST`, and explains how to set it when it is empty.
- The host check in `security.py` accepts the computer's own `.local` name.

### Pairing

Taken from `rndtv` (`core/remote.py`, `web/src/qr.js`): the short alphabet without
look-alike characters, the code in the fragment of the address so that it stays out of
logs, the limit on attempts, and the bundled `qrcode-generator`. Its rooms, roles and
message relay are not needed.

- The code has six characters, works once, and lives only while the panel is open.
- The phone exchanges it at `POST /api/phones/claim` for a random key in an `HttpOnly`,
  `SameSite=Strict` cookie. The server keeps the key's hash, a name for the phone and when
  it was last seen, in `data/phones.json`.
- On port 8001 everything under `/api` and `/ws` needs the key, except `claim`. Without a
  key the page shows a field for typing the code. This is also the way in when a home
  screen icon does not share cookies with the browser.
- Removing a phone takes effect at once and closes its sockets.
- Phones cannot pair other phones or remove them.

The connection is plain HTTP. Somebody on the same Wi-Fi who can listen to its traffic
could read it, including the key. The README has to say so and advise against using it on
public networks.

### Upload

- `POST /api/uploads` starts one with a name and size, `PUT /api/uploads/{id}?offset=`
  sends a part, `GET /api/uploads/{id}` tells how much has arrived. The last part goes
  into `finalize_uploaded_media`, as now.
- After a lost connection the phone asks for the offset and goes on.
- A reloaded page loses access to the file. The project then says **Choose this video
  again to finish uploading**, and the upload goes on from where it stopped.
- **Editing starts before the upload ends.** The phone plays its own file. Captions and
  export wait for the upload and say so.
- Several files upload one after another. Unfinished uploads are deleted after a day.

### Playback and film strip

- Every video gets a light copy: short side 540 px, H.264, SDR, a keyframe at least every
  half second. Phones play it, the desktop keeps what it plays now. Until the copy is
  ready the phone plays the original where it can.
- Thumbnails come in sheets of 60, one per second of video, each made when first asked
  for. This replaces the 40 stretched images and allows zooming.

### Getting the result onto the phone

- Every finished video has **Save**, which downloads the file. On an iPhone it goes to
  Files, and from there to Photos.
- The system share sheet, which could hand a video straight to Instagram or Photos, works
  only over HTTPS. See *Later*.

### Sleep

On macOS `caffeinate` runs while a phone is active or a job is running, so the computer
does not fall asleep in the middle of an edit. It cannot prevent sleep with the lid closed.

### Done when

- An iPhone and an Android phone pair through the camera, reload, restart, and stay paired.
- Without a key, port 8001 gives nothing but the page and `claim`. Tests go through every
  route and fail when a new one is left open.
- Port 8000 does not answer from another device.
- A removed phone loses access without reloading.
- An upload of 1 GB survives Wi-Fi being switched off and on, and the file's hash matches.
- Pairing works in Docker with `PHONE_HOST` set.

## Phase 3. The phone editor

The first complete result: the whole path from gallery to finished video on a phone.

### Shared core

- `project/ops.ts`: pure functions that take a project and return a changed one: add
  source, mark clip, split, trim, delete, duplicate, move, new output. Undo works on their
  results, through `zundo` as now.
- `project/timeline.ts`: the same time functions as `timeline.py`. Both are tested against
  one file of cases, so preview and export cannot drift apart.
- `ClipPlayer`: plays a list of clips with two `<video>` elements. While one plays, the
  other waits at the start of the next clip. Linked tracks follow it through `audioMix.ts`.
  Both elements need `playsInline`, which is missing today, and both have to be started
  by the first tap, or iOS will refuse the second one.
- Autosave sends the project with its revision. The existing queue, retries and recovery
  after a closed page stay.

### Layout

The phone layout is a separate set of screens over the same core, chosen by screen size.
`?render=1` skips it, because the export photographs that page.

**Home.** Recent projects with a picture, and **New**. New opens the gallery with several
files allowed. One video opens Cut, several open Join. A link can be pasted as well.

**Cut.** From top to bottom: video, the whole source as a strip with the marked parts,
the list of shorts, one large button.

- The button reads **Start clip here**, then **End clip here**. Video goes on playing.
- Every marked part becomes an output with one clip and appears in the list.
- **Text** shows the transcript. Select sentences and press **Make a short**.
- Parts may overlap. Their edges can be dragged on the strip.
- Tapping a short opens it in Edit. **Export 3** exports the ticked ones.
- Format and caption style chosen for one short can be applied to all of them.

**Join.** Large tiles in order.

- Hold a tile and drag it to move it. **Move left** and **Move right** do the same.
- **+** adds files. Tapping a tile offers trim, copy and delete.
- **Even out volume** is on by default. It measures each source once and sets the volume
  of its clips.

**Edit.** Video, timeline, tools.

- The playhead stays in the middle and the strip moves under it. Pinch to zoom.
- Tap a clip to select it. Its handles sit outside its edges, with a touch area of at
  least 44 px. While trimming, the video shows the frame at the edge.
- Edges snap to words, neighbouring clips and the playhead. Buttons step by one frame.
- **Split** and **Delete** never change places. The other tools are **Frame**, **Text** and
  **Sound**, each in a panel at the bottom that leaves the video visible.
- Deletion does not ask. Undo is always in reach.
- **Remove pauses** cuts the clip at its silences. The result is ordinary clips that can
  be seen and undone, instead of a setting that takes effect in the export.

**Text.** Ready styles first, with a sample of each. Below them mode, colour and size. All
other present settings are under **More**. Tapping a caption in the video edits its words.

**Export.** A list with progress for each video. It can be left and reopened, and the
phone can be locked. Finished videos have **Save**.

### One project, two devices

- The device that opened a project last edits it. Others show **Being edited on your
  phone** and **Edit here**.
- **Edit here** first asks the other device to save, then takes over.
- If the other device was offline and later sends changes to an older revision, they are
  saved as a copy of the project. Nothing is overwritten and nothing is lost.

### Done when

- On a real iPhone and a real Android phone: a 20-minute video from the gallery becomes
  five shorts with captions in one format, all exported and saved.
- On the same phones: eight clips are joined, reordered, trimmed and exported.
- Playback crosses a cut without a visible black frame or a jump in the sound.
- The phone preview and the export show the same captions at the same moments.
- Everything works with one thumb at 360x640, and nothing is hidden behind the browser's
  bars or the keyboard.
- Editing on both devices in turn, with one of them offline, loses no change.
- Browser tests cover Cut, Join and Edit at phone size with touch.

## Phase 4. The desktop on the same core

- A switch in the top bar: Cut, Join, Edit.
- **Left**: sources and output videos with tick boxes for export.
- **Centre**: the video, much larger. A vertical one now gets 158x282 px in a 1440x900
  window, because the audio rows take the height.
- **Right**: tabs for transcript, captions, frame and sound.
- **Bottom**: the timeline over the whole width, with audio rows that fold.
- The playhead moves, the strip stays. The wheel zooms.
- Space plays, `I` and `O` mark a clip, `S` splits, arrows step by frame. The present
  shortcuts stay, and `HotkeysHelp.tsx` lists them all.
- Several files can be dropped at once.
- A project from the shorts pipeline opens in Edit, ready to check and export, with no
  more steps than now.

The old editor components and the old in/out trimming are removed here. The calls listed
under *Existing API* stay.

Until this phase, the desktop opens projects of one clip in the present editor, and all
others in the phone layout in the middle of the window.

### Done when

- Everything the present editor can do is still possible, checked against the feature list
  in the README.
- The browser tests cover the same behaviour in the new layout.
- At 1440x900 a vertical video is at least 500 px high.
- The README describes Cut, Join and the phone, with new pictures.

## Later

Not needed for the phases above, and none of them has to be redone for it.

- **HTTPS for the desktop.** Brings the share sheet (straight to Instagram, TikTok or
  Photos), and a phone screen that stays on. Needs a certificate the phone trusts.
- **Outside the home network.** A temporary `cloudflared` tunnel as a separate, clearly
  marked button, because the video then passes through Cloudflare.

## Risks to check first

These can change the plan, so they are tried on real phones before the work that depends
on them.

| Risk | Before | If it fails |
|---|---|---|
| iOS does not switch smoothly between two video elements | Phase 3 | The desktop prepares one light video of the whole output after each edit |
| The `.local` name does not open on some Android phones | Phase 2 | IP address in the code for those phones |
| A home screen icon loses its pairing | Phase 2 | Type the code once inside the icon's page |
| The Wi-Fi keeps devices apart, as guest networks do | Phase 2 | The page cannot help: the panel names the cause and suggests the phone's hotspot |
| A long list of clips needs too much memory in ffmpeg | Phase 1 | Render in groups and join the results |
| macOS or Windows firewall blocks port 8001 | Phase 2 | The panel notices that no phone has connected and says what to allow |

## Order and delivery

Phases go in order, each in its own branch and pull request, or several small ones. After
every phase `master` is usable and the shorts pipeline works. Phase 2 needs no part of the
new interface, so it can be tried with the present editor on a tablet. Every pull request
updates the README for what it changes.
