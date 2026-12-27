"""Cut the trailer of Cut/Storm in Cut/Storm, through its API.

    python build.py <server> <footage> <out.mp4> [scene ...]

`footage` holds what story.py needs and makes, music.wav,
whole/ looks/ strip/ phone/ (frames from film.mjs) and shorts/1.mp4 to 5.mp4. With scenes, only their pages are drawn.
"""
import base64
import json
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).parent
ROOT = HERE.parent.parent
SERVER, FOOTAGE, OUT = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
BEAT = 60 / 140
BAR = 4 * BEAT
ALPHA = {"yours"}
# When these scenes begin.
VOICE, DROP = 4 * BAR, 6 * BAR


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    r = urllib.request.Request(SERVER + path, method=method, data=data, headers={"Content-Type": "application/json"})
    try:
        return json.load(urllib.request.urlopen(r))
    except urllib.error.HTTPError as e:
        sys.exit(f"{method} {path}: {e.code} {e.read().decode()[:800]}")


def post_file(path, field, file, **form):
    args = ["curl", "-sf", SERVER + path, "-F", f"{field}=@{file}"]
    for k, v in form.items():
        args += ["-F", f"{k}={v}"]
    return json.loads(subprocess.run(args, check=True, capture_output=True, text=True).stdout)


def data_url(path, kind):
    return f"data:{kind};base64," + base64.b64encode(Path(path).read_bytes()).decode()


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, args)], check=True)


def video(name, file):
    manifest = {"name": f"trailer {name}", "subtitles": None}
    return post_file("/api/projects", "video", file, manifest=json.dumps(manifest))["video_id"]


def film(name, size):
    """The frames of a shot as a video."""
    out = FOOTAGE / f"{name}.mp4"
    ffmpeg("-framerate", 30, "-i", FOOTAGE / name / "%04d.jpg", "-vf", f"scale={size}:flags=lanczos:eval=frame,setsar=1,format=yuv420p", "-c:v", "libx264", "-crf", 12, out)
    return video(name, out)


def page_data():
    d = json.loads((HERE / "trailer.json").read_text())
    story = json.loads((FOOTAGE / "story.json").read_text())
    # From "there's" on. It was heard as "there is": one word in the script.
    d["draft"] = story["draft"][7:]
    there, is_, *rest = story["voice"][7:]
    d["voice"] = [{**there, "end": is_["end"]}, *rest]
    d["waveFrom"] = next(w["start"] for w in rest if w["text"] == "with") - 2 * BAR
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(d["waveFrom"]), "-i", FOOTAGE / "voice.wav", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], check=True, capture_output=True).stdout
    loud = [max(map(abs, memoryview(raw[i:i + 640]).cast("h"))) for i in range(0, len(raw) - 640, 640)][:132]
    d["wave"] = [round(v / max(loud), 3) for v in loud]
    d["logo"] = data_url(ROOT / "design-assets/lockup-dark-transparent-1920.png", "image/png")
    return d


def main():
    page = (HERE / "page.html").read_text().replace("/*DATA*/null", json.dumps(page_data()))
    page = page.replace("url(ANTON)", f"url({data_url(ROOT / 'data/fonts/Anton-Regular.ttf' if (ROOT / 'data/fonts/Anton-Regular.ttf').exists() else FOOTAGE / 'Anton-Regular.ttf', 'font/ttf')})")
    page = page.replace("url(ROBOTO)", f"url({data_url(ROOT / 'frontend/src/assets/fonts/roboto.woff2', 'font/woff2')})")
    names = ["ask", "draft", "voice", "drop", "yours", "phone", "others", "no", "mark", "end"]
    pages = {}
    for name in names:
        made = call("POST", "/api/live", {"name": f"trailer {name}", "page": page.replace("ALPHA", "true" if name in ALPHA else "false"), "values": {"scene": name}})
        pages[name] = made["id"]
    for name, i in pages.items():
        while (m := call("GET", f"/api/media/{i}"))["status"] not in ("done", "error"):
            time.sleep(1)
        if m["status"] == "error":
            sys.exit(f"{name}: {m['error']}")
        print("drawn", name, m["duration"])
    films = {n: film(n, "1920:1080") for n in ("whole", "looks", "strip")}
    phone = film("phone", "780:1688")
    draft, voiced, finished = [video(n, FOOTAGE / f"{n}.mp4") for n in ("draft", "voiced", "finished")]
    shorts = [video(f"short {n}", FOOTAGE / f"shorts/{n}.mp4") for n in range(1, 6)]
    music, voice = [post_file("/api/extra-audio", "file", FOOTAGE / f"{n}.wav")["extra_audio_id"] for n in ("music", "voice")]
    story = json.loads((FOOTAGE / "story.json").read_text())
    take = story["take"][0]
    said, guess = {w["text"]: w["start"] for w in story["voice"]}, {w["text"]: w["start"] for w in story["draft"]}
    # The voice is heard from its first word, and says "with the train on his head" on the drop.
    begins = said["with"] - 2 * BAR

    plan = [("ask", pages["ask"], 2), ("draft", pages["draft"], 2), ("voice", pages["voice"], 2), ("drop", pages["drop"], 2), ("whole", films["whole"], 1), ("looks", films["looks"], 1),
            ("strip", films["strip"], 1), ("phone", pages["phone"], 1), ("others", pages["others"], 2), ("no", pages["no"], 2), ("mark", pages["mark"], 2), ("end", pages["end"], 2)]
    pid = pages["ask"]
    clips = [{"id": n, "media_id": m, "in_sec": 0, "out_sec": round(bars * BAR, 6), "volume": 0} for n, m, bars in plan]

    def over(name, media, clip, at, end, **more):
        return {"id": name, "media_id": media, "start": {"clip": clip, "at": round(at, 6)}, "end": end if isinstance(end, dict) else round(end, 6), "backdrop": False, **more}

    inserts = [
        # The guy comes out on the second bar.
        over("draft", draft, "draft", 0, 2 * BAR, size=0.9, x=95, in_sec=round(guess["guy"] - BAR, 3)),
        over("voiced", voiced, "voice", 0, 2 * BAR, size=0.9, x=95, in_sec=round(begins - take, 3)),
        over("close", finished, "drop", 0, BAR, in_sec=round(said["with"] - take, 3)),
        over("wide", finished, "drop", BAR, BAR, in_sec=0.3),
        over("yours", pages["yours"], "whole", 0, 3 * BAR, mode="fill"),
        over("phone", phone, "phone", 0, BAR, size=0.95, x=74, enter={"kind": "fly", "side": "bottom", "duration": 0.2}),
        *[over(f"s{n}", m, "others", n * BEAT, {"clip": "others", "at": round(2 * BAR, 6)}, size=0.6, x=2 + n * 24, y=22, **({} if n == 0 else {"enter": {"kind": "zoom", "duration": 0.12}})) for n, m in enumerate(shorts)],
    ]
    try:
        project = call("GET", f"/api/projects/{pid}")["project"]
    except SystemExit:
        project = None
    out = {"id": pid, "name": "Trailer", "clips": clips, "canvas": {"mode": "preset", "preset": "16:9"}, "captions": {"enabled": False}, "inserts": inserts,
           "tracks": [{"id": music, "name": "music", "role": "music", "duck": 6},
                      {"id": voice, "name": "voice", "role": "voice", "volume": 1.1, "start": round(VOICE - begins + take, 3), "in_sec": round(take, 3), "end": round(DROP + said["head"] - said["with"] + 0.45, 3)}], "loudness": -14}
    project = {"id": pid, "name": "Cut/Storm trailer", "sources": [{"media_id": m} for m in dict.fromkeys(m for _, m, _ in plan)], "outputs": [out], "revision": (project or {}).get("revision", 0)}
    call("PUT", f"/api/projects/{pid}", {"base_revision": project["revision"], "project": project})
    call("POST", f"/api/projects/{pid}/exports", {})
    while (e := call("GET", f"/api/exports?project_id={pid}")[0])["state"] not in ("done", "error"):
        time.sleep(2)
    if e["state"] == "error":
        sys.exit(e["error"])
    urllib.request.urlretrieve(f"{SERVER}/api/projects/{pid}/download?output={pid}", OUT)
    print(OUT, e["bytes"], f"{SERVER}/?project={pid}")


main()
