"""Cut the trailer of Cut/Storm in Cut/Storm, through its API.

    python build.py <server> <footage> <out.mp4> [scene ...]

`footage` holds: hat.mp4 (the video that the trailer talks about), fallout.mp4 (what it was cut from), music.wav,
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
ALPHA = {"ask", "yours"}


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
    tiles = FOOTAGE / "tiles"
    tiles.mkdir(exist_ok=True)
    n = 26
    for i in range(n):
        ffmpeg("-ss", (i + 0.5) / n * d["duration"], "-i", FOOTAGE / "fallout.mp4", "-frames:v", 1, "-vf", "crop=iw:iw*1.25,scale=560:-2", "-q:v", 3, tiles / f"{i}.jpg")
    d["tiles"] = [data_url(tiles / f"{i}.jpg", "image/jpeg") for i in range(n)]
    d["logo"] = data_url(ROOT / "design-assets/lockup-dark-transparent-1920.png", "image/png")
    return d


def main():
    page = (HERE / "page.html").read_text().replace("/*DATA*/null", json.dumps(page_data()))
    page = page.replace("url(ANTON)", f"url({data_url(ROOT / 'data/fonts/Anton-Regular.ttf' if (ROOT / 'data/fonts/Anton-Regular.ttf').exists() else FOOTAGE / 'Anton-Regular.ttf', 'font/ttf')})")
    page = page.replace("url(ROBOTO)", f"url({data_url(ROOT / 'frontend/src/assets/fonts/roboto.woff2', 'font/woff2')})")
    names = ["ask", "work", "drop", "yours", "phone", "others", "no", "mark", "end"]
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
    phone, hat, fallout = film("phone", "780:1688"), video("hat", FOOTAGE / "hat.mp4"), video("fallout", FOOTAGE / "fallout.mp4")
    shorts = [video(f"short {n}", FOOTAGE / f"shorts/{n}.mp4") for n in range(1, 6)]
    music = post_file("/api/extra-audio", "file", FOOTAGE / "music.wav")["extra_audio_id"]

    plan = [("ask", fallout, 2), ("work", pages["work"], 2), ("drop", pages["drop"], 2), ("whole", films["whole"], 1), ("looks", films["looks"], 1),
            ("strip", films["strip"], 1), ("phone", pages["phone"], 1), ("others", pages["others"], 2), ("no", pages["no"], 2), ("mark", pages["mark"], 2), ("end", pages["end"], 2)]
    pid = pages["ask"]
    clips = [{"id": n, "media_id": m, "in_sec": 0, "out_sec": round(bars * BAR, 6), "volume": 0} for n, m, bars in plan]
    # The guy with the train runs behind the question.
    clips[0].update(in_sec=12.0, out_sec=round(12.0 + 2 * BAR, 6), frame={"mode": "fill", "x": 50, "y": 34, "zoom": 1})

    def over(name, media, clip, at, end, **more):
        return {"id": name, "media_id": media, "start": {"clip": clip, "at": round(at, 6)}, "end": end if isinstance(end, dict) else round(end, 6), "backdrop": False, **more}

    inserts = [
        over("ask", pages["ask"], "ask", 12.0, 2 * BAR, mode="fill"),
        over("hat", hat, "drop", 0, 2 * BAR, in_sec=0.4),
        over("yours", pages["yours"], "whole", 0, 3 * BAR, mode="fill"),
        over("phone", phone, "phone", 0, BAR, size=0.95, x=74, enter={"kind": "fly", "side": "bottom", "duration": 0.2}),
        *[over(f"s{n}", m, "others", n * BEAT, {"clip": "others", "at": round(2 * BAR, 6)}, size=0.6, x=2 + n * 24, y=22, **({} if n == 0 else {"enter": {"kind": "zoom", "duration": 0.12}})) for n, m in enumerate(shorts)],
    ]
    try:
        project = call("GET", f"/api/projects/{pid}")["project"]
    except SystemExit:
        project = None
    out = {"id": pid, "name": "Trailer", "clips": clips, "canvas": {"mode": "preset", "preset": "16:9"}, "captions": {"enabled": False}, "inserts": inserts,
           "tracks": [{"id": music, "name": "music", "role": "music"}], "loudness": -14}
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
