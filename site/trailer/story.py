"""One line of a script, from the first sketch to the finished scene: what the site and the trailer show.

    python story.py <server> <footage>

`footage` holds voice.wav, the line as a person read it, and fallout.mp4 with the finished scene. Writes draft.mp4,
voiced.mp4, finished.mp4 and story.json there.
"""
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

SERVER, FOOTAGE = sys.argv[1], Path(sys.argv[2])
SKETCH = Path(__file__).parent.parent / "examples/sketch.html"
LINE = "Now, the story going around is that there's a guy running under the tracks with the train on his head."
PROJECT = "f0" * 8


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(SERVER + path, method=method, data=data, headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r))


def ready(media):
    while (m := call("GET", f"/api/media/{media}"))["status"] not in ("done", "error"):
        time.sleep(1)
    assert m["status"] == "done", m["error"]
    return m


def upload(file, **more):
    up = call("POST", "/api/uploads", {"name": file.name, "size": file.stat().st_size, "language": "en", **more})
    r = urllib.request.Request(f"{SERVER}/api/uploads/{up['id']}?offset=0", method="PUT", data=file.read_bytes())
    return json.load(urllib.request.urlopen(r))["media_id"]


def save(project):
    try:
        project["revision"] = call("GET", f"/api/projects/{PROJECT}")["project"]["revision"]
    except urllib.error.HTTPError:
        project["revision"] = 0
    call("PUT", f"/api/projects/{PROJECT}", {"base_revision": project["revision"], "project": project})


def export(name):
    call("POST", f"/api/projects/{PROJECT}/exports", {})
    while (e := call("GET", f"/api/exports?project_id={PROJECT}")[0])["state"] not in ("done", "error"):
        time.sleep(1)
    assert e["state"] == "done", e["error"]
    urllib.request.urlretrieve(f"{SERVER}/api/projects/{PROJECT}/download?output={PROJECT}", FOOTAGE / name)
    print(name)


# 1. The script. Nobody has read it yet, so the times are a guess.
words, t = [], 0.2
for w in LINE.split():
    d = 0.16 + 0.045 * len(w)
    words.append({"text": w, "start": round(t, 2), "end": round(t + d, 2)})
    t += d + 0.03
length = round(t + 0.3, 2)
silent = call("POST", "/api/live", {"name": "line 1", "duration": length, "words": words})["id"]

# 2. The sketch, in two scenes. The second begins on "guy".
above, below = [call("POST", "/api/live", {"name": f"sketch {s}", "page": SKETCH.read_text(), "values": {"scene": s}})["id"] for s in ("above", "below")]
ready(above), ready(below)
guy = next(w["start"] for w in words if w["text"] == "guy")
look = call("GET", "/api/presets")["shorts"]
clip = {"id": "line-1", "media_id": silent, "in_sec": 0, "out_sec": length, "line": LINE}
video = {
    "id": PROJECT, "name": "The train is a hat", "clips": [clip], "canvas": look["canvas"],
    "captions": {"enabled": True, "style": look["style"], "position": {**look["position"], "y_pct": 81}, "size": look["size"]},
    "inserts": [
        {"id": "above", "media_id": above, "mode": "fill", "start": {"clip": "line-1", "at": 0}, "end": "next"},
        {"id": "below", "media_id": below, "mode": "fill", "start": {"clip": "line-1", "at": guy}, "end": {"clip": "line-1", "at": length}},
    ],
}
project = {"id": PROJECT, "name": "The train is a hat", "sources": [{"media_id": silent}], "outputs": [video]}
save(project)
export("draft.mp4")

# 3. The recording. What was pinned to a word goes to the same word in it.
voice = upload(FOOTAGE / "voice.wav", transcribe=True)
said = [w for s in ready(voice)["segments"] for w in s["words"]]
pins = [video["inserts"][0]["start"], video["inserts"][1]["start"], video["inserts"][1]["end"]]
found = call("POST", "/api/match", {"line": words, "recording": said, "text": LINE, "moments": [p["at"] for p in pins], "edges": [0, length]})
best = max(found, key=lambda r: r["score"])
for pin, moment in zip(pins, best["moments"]):
    pin["at"] = moment["at"]
clip["takes"] = [{"media_id": silent, "in_sec": 0, "out_sec": length}]
clip.update(media_id=voice, in_sec=best["in_sec"], out_sec=best["out_sec"])
project["sources"].append({"media_id": voice})
save(project)
export("voiced.mp4")

# 4. The finished scene goes where the sketch was, and closer on "with the train on his head".
scene = upload(FOOTAGE / "fallout.mp4", transcribe=False)
ready(scene)
start, end = best["in_sec"], best["out_sec"]
closer = next(w["start"] for w in said if w["text"] == "with")
video["inserts"] = [
    {"id": "wide", "media_id": scene, "in_sec": 12.0, "mode": "fill", "start": {"clip": "line-1", "at": start}, "end": "next"},
    {"id": "close", "media_id": scene, "in_sec": 12.0 + closer - start, "mode": "fill", "size": 1.35, "x": 50, "y": 62, "push": 0.08,
     "start": {"clip": "line-1", "at": closer}, "end": {"clip": "line-1", "at": end}},
]
save(project)
export("finished.mp4")
story = {"draft": words, "voice": [w for w in said if start <= w["start"] < end], "guess": length, "take": [start, end]}
(FOOTAGE / "story.json").write_text(json.dumps(story, indent=1))
