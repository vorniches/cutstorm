"""Live pages and silent stand-ins turned into media files."""
from __future__ import annotations

import subprocess
import sys
import time

import pytest

from app import export_jobs, light, live, projects, storage
from app.transcribe import probe
from tests.test_clip_projects import OUT1, client, clip, colour, data, export, frames, media, project  # noqa: F401

# The canvas goes from black to the given colour in the second half; the words come with it.
CANVAS = """<!doctype html><body><canvas width="1920" height="1080"></canvas><script type="module">
const canvas = document.querySelector("canvas");
const gl = canvas.getContext("webgl");
let color;
window.clip = {
  canvas,
  settings: [{ id: "color", type: "color", value: [0, 1, 0] }, { id: "length", type: "number", value: 1 }],
  async open(v) {
    color = v.color;
    return { duration: v.length, words: [
      { start: 0.1, end: 0.3, text: "Hello," }, { start: 0.3, end: 0.5, text: "there." }, { start: 0.6, end: 0.9, text: "Bye." },
    ] };
  },
  async draw(t) {
    gl.clearColor(...(t < 0.5 ? [0, 0, 0] : color), 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  },
};
</script>"""


def plain(open_="return { duration: 0.2 }", draw="document.body.style.background = 'rgb(200, 40, 90)'", before=""):
    return f"<!doctype html><body><script>{before}; window.clip = {{ async open(v) {{ {open_} }}, async draw(t) {{ {draw} }} }}</script>"


def wait(client, media_id: str) -> dict:
    deadline = time.time() + 60
    while time.time() < deadline:
        found = client.get(f"/api/media/{media_id}").json()
        if found["status"] != "pending":
            return found
        time.sleep(0.05)
    raise AssertionError(found)


def make(client, page: str, **more) -> dict:
    r = client.post("/api/live", json={"name": "host", "page": page, **more})
    assert r.status_code == 200, r.text
    return wait(client, r.json()["id"])


def near(got, want, by=6) -> bool:
    return all(abs(int(a) - b) <= by for a, b in zip(got, want))


def test_a_page_becomes_a_video_with_its_words(client):
    made = make(client, CANVAS, values={"color": [1, 0.5, 0]})
    assert (made["status"], made["error"], made["has_audio"], made["fps"]) == ("done", None, False, [30, 1])
    assert (made["width"], made["height"], made["name"]) == (1920, 1080, "host")
    assert [s["text"] for s in made["segments"]] == ["Hello, there.", "Bye."]
    seen = frames(storage.find_media_file(made["id"]))
    assert len(seen) == 30
    assert all(near(f, (0, 0, 0)) for f in seen[:15])
    assert all(near(f, (255, 128, 0)) for f in seen[15:])


def test_a_page_without_a_canvas_is_photographed(client):
    made = make(client, plain())
    seen = frames(storage.find_media_file(made["id"]))
    assert len(seen) == 6, made
    assert all(near(f, (200, 40, 90)) for f in seen), seen


def test_the_editor_gets_a_draft_and_the_export_the_full_size(client):
    # Red in a small window, blue in a big one.
    page = plain(open_="return { duration: 0.2 }", draw="document.body.style.background = innerWidth < 1900 ? 'rgb(250, 0, 0)' : 'rgb(0, 0, 250)'")
    made = make(client, page)
    draft = storage.find_media_file(made["id"])
    assert (probe(draft).width, probe(draft).height, made["width"]) == (1280, 720, 1920)
    assert all(near(f, (250, 0, 0)) for f in frames(draft))
    body = project([{"id": OUT1, "clips": [clip(made["id"], 0, 0.2)], "canvas": {"preset": "source"}}])
    found = export(client, body)[OUT1]
    assert found["state"] == "done", found["error"]
    out = storage.output_path(OUT1)
    assert (probe(out).width, probe(out).height) == (1920, 1080)
    assert all(near(f, (0, 0, 250)) for f in frames(out))
    assert all(near(f, (250, 0, 0)) for f in frames(draft)), "the draft in the editor stays"
    final = storage.final_path(made["id"])
    before = final.stat().st_mtime_ns
    client.post(f"/api/projects/{body['id']}/exports", json={})
    while export_jobs.busy():
        time.sleep(0.02)
    assert final.stat().st_mtime_ns == before
    projects.delete_media(made["id"])
    assert not final.exists()


def test_an_export_says_why_a_live_clip_failed(client):
    page = plain(draw="if (innerWidth > 1900) throw new Error('too big for me')")
    made = make(client, page)
    found = export(client, project([{"id": OUT1, "clips": [clip(made["id"], 0, 0.2)]}]))[OUT1]
    assert found["state"] == "error"
    assert "too big for me" in found["error"]
    storage.UPLOADS_DIR.joinpath(f"live_{made['live']['page']}.html").unlink()
    client.post(f"/api/projects/{'c' * 16}/exports", json={})
    while export_jobs.busy():
        time.sleep(0.02)
    assert "Send it again" in client.get(f"/api/exports?project_id={'c' * 16}").json()[0]["error"]


def test_a_setting_is_changed_without_sending_the_page(client):
    made = make(client, CANVAS, values={"length": 0.8})
    assert [s["id"] for s in made["live"]["settings"]] == ["color", "length"]
    assert made["live"]["values"] == {"length": 0.8}
    r = client.post(f"/api/media/{made['id']}/live", json={"values": {"color": [0, 0, 1]}}).json()
    other = wait(client, r["id"])
    assert (other["name"], other["duration"]) == ("host", pytest.approx(0.8))
    assert other["live"]["values"] == {"length": 0.8, "color": [0, 0, 1]}
    assert other["live"]["words"] == made["live"]["words"], "the same words at the same times"
    assert near(frames(storage.find_media_file(other["id"]))[-1], (0, 0, 255))
    silent = client.post("/api/live", json={"name": "x", "duration": 1}).json()["id"]
    assert client.post(f"/api/media/{silent}/live", json={"values": {}}).status_code == 404


def test_the_page_for_the_editor_is_cut_off(client):
    made = make(client, CANVAS, values={"length": 0.8})
    r = client.get(f"/api/live/{made['live']['page']}")
    assert "sandbox allow-scripts" in r.headers["content-security-policy"]
    assert "allow-same-origin" not in r.headers["content-security-policy"]
    assert r.text.startswith("<!doctype html><script>"), "the doctype stays first"
    assert client.get("/api/live/" + "0" * 16).status_code == 404
    assert client.get("/api/live/..%2Fsecret").status_code == 404


def test_pages_nobody_uses_are_deleted(client):
    made = make(client, CANVAS, values={"length": 0.8})
    assert live.sweep_pages(0) == 0
    projects.delete_media(made["id"])
    assert live.sweep_pages(3600) == 0
    assert live.sweep_pages(0) == 1


def test_the_same_page_and_values_are_drawn_once(client):
    made = make(client, CANVAS)
    path = storage.find_media_file(made["id"])
    before = path.stat().st_mtime_ns
    again = client.post("/api/live", json={"name": "renamed", "page": CANVAS}).json()
    assert (again["id"], again["status"], again["name"]) == (made["id"], "done", "renamed")
    assert path.stat().st_mtime_ns == before
    assert make(client, CANVAS, values={"length": 0.8})["id"] != made["id"]


@pytest.mark.parametrize("page, says", [
    (plain(open_="throw new Error('no such line')"), "no such line"),
    (plain(draw="if (t > 0.1) throw new Error('lost the head')"), "lost the head"),
    (plain(before="nothing.here()"), "nothing is not defined"),
    (plain(open_="return { duration: 0 }"), "duration"),
    (plain(open_="return { duration: 1, words: [{ start: 2, end: 3, text: 'late' }] }"), "'late'"),
    (plain(open_="await fetch('http://127.0.0.1:8000/api/projects'); return { duration: 1 }"), "network"),
    (plain(open_="localStorage.a = 1; return { duration: 1 }"), "sandboxed"),
])
def test_what_goes_wrong_in_the_page_is_told(client, page, says):
    failed = make(client, page)
    assert failed["status"] == "error"
    assert says in failed["error"]
    assert storage.find_media_file(failed["id"]) is None
    assert not list(storage.UPLOADS_DIR.glob(".incoming-live-*"))


def test_a_page_without_a_clip_is_given_up(client, monkeypatch):
    monkeypatch.setattr(live, "START_TIMEOUT_SEC", 1)
    assert "never set window.clip" in make(client, "<p>hello")["error"]
    assert "open() took longer" in make(client, plain(open_="await new Promise(() => {})"))["error"]


def test_a_drawing_can_be_cancelled_and_started_again(client):
    long = {"name": "host", "page": CANVAS, "values": {"length": 60}}
    media_id = client.post("/api/live", json=long).json()["id"]
    waiting = client.post("/api/live", json={"name": "host", "page": CANVAS, "values": {"length": 0.8}}).json()["id"]
    while client.get(f"/api/media/{media_id}").json()["percent"] < 1:
        time.sleep(0.02)
    for one in (waiting, media_id):
        assert client.post(f"/api/export/{one}/cancel").json()["cancelled"]
        assert wait(client, one)["status"] == "cancelled"
    assert make(client, CANVAS, values={"length": 0.8})["status"] == "done"
    while export_jobs.busy():
        time.sleep(0.02)


def test_silence_stands_in_for_a_recording(client):
    body = {"name": "line 4", "duration": 2.5, "words": [{"start": 0, "end": 1, "text": "Not"}, {"start": 1, "end": 2.6, "text": "yet."}]}
    made = client.post("/api/live", json=body).json()
    assert (made["status"], made["is_audio_only"], made["name"]) == ("done", True, "line 4")
    assert made["duration"] == pytest.approx(2.5, abs=0.001)
    assert [(s["text"], s["end"]) for s in made["segments"]] == [("Not yet.", 2.5)]
    assert client.post("/api/live", json=body).json()["id"] == made["id"]
    assert projects.is_media_only(made["id"])


@pytest.mark.parametrize("body", [
    {}, {"page": "<p>", "duration": 1}, {"duration": 0}, {"duration": 1, "words": [{"start": 1, "end": 2, "text": "late"}]},
])
def test_an_unusable_request_is_refused(client, body):
    assert client.post("/api/live", json={"name": "x", **body}).status_code == 422


def test_a_page_stands_between_two_videos(client, data):
    red, blue = media(data, "a" * 16, *colour("red")), media(data, "b" * 16, *colour("blue"))
    made = make(client, CANVAS)
    found = export(client, project([{"id": OUT1, "clips": [
        clip(red, 0, 1), {"id": "live", "media_id": made["id"], "in_sec": 0, "out_sec": 1}, clip(blue, 0, 1),
    ], "canvas": {"preset": "16:9"}}]))
    assert found[OUT1]["state"] == "done", found[OUT1]["error"]
    seen = frames(storage.output_path(OUT1))
    assert len(seen) == 90
    assert probe(storage.output_path(OUT1)).has_audio
    assert all(near(f, (0, 0, 0)) for f in seen[30:45]) and all(near(f, (0, 255, 0)) for f in seen[45:60])


# Half of the frame is empty, a quarter is seen through by half.
CLEAR = """<!doctype html><body><canvas></canvas><script>
const canvas = document.querySelector("canvas"), g = canvas.getContext("2d");
window.clip = {
  %s alpha: true,
  async open() { return { duration: 0.5 }; },
  async draw() {
    canvas.width = innerWidth; canvas.height = innerHeight;
    document.body.style.margin = 0;
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = "rgb(255, 0, 0)"; g.fillRect(0, 0, innerWidth / 4, innerHeight);
    g.fillStyle = "rgba(255, 0, 0, 0.5)"; g.fillRect(innerWidth / 4, 0, innerWidth / 4, innerHeight);
  },
};
</script>"""


@pytest.mark.parametrize("canvas", ["canvas,", ""], ids=["canvas", "photographed"])
def test_a_page_can_be_seen_through(client, data, canvas):
    from tests.test_inserts import at, insert
    made = make(client, CLEAR % canvas)
    assert (made["status"], made["alpha"], made["error"]) == ("done", True, None)
    assert client.get(f"/api/video/{made['id']}").headers["content-type"] == "video/webm"
    lime = media(data, "b" * 16, *colour("lime", size="1920x1080"))
    over = insert(made["id"], ("b0", 0.2), ("b0", 0.6), backdrop=False)
    fly = {**over, "enter": {"kind": "fade", "duration": 0.1}}
    wide = {"canvas": {"preset": "source", "bg_color": "#0000FF"}}
    done = export(client, project([
        {"id": OUT1, **wide, "clips": [clip(made["id"], 0, 0.4)]},
        {"id": "2" * 16, **wide, "clips": [clip(lime, 0, 1)], "inserts": [over]},
        {"id": "3" * 16, **wide, "clips": [clip(lime, 0, 1)], "inserts": [fly]},
        {"id": "4" * 16, **wide, "clips": [{**clip(made["id"], 0, 0.4), "frame": {"mode": "fill", "x": 0, "y": 0, "zoom": 1.2}}]},
    ]))
    assert all(d["state"] == "done" for d in done.values()), done
    alone = storage.output_path(OUT1)
    assert near(at(alone, 5, 0.1, 0.5), (255, 0, 0), 12)
    assert near(at(alone, 5, 0.4, 0.5), (128, 0, 128), 14)
    assert near(at(alone, 5, 0.8, 0.5), (0, 0, 255), 12)
    assert near(at(storage.output_path("4" * 16), 5, 0.8, 0.5), (0, 0, 255), 12)
    for out in ("2" * 16, "3" * 16):
        found = storage.output_path(out)
        assert near(at(found, 12, 0.1, 0.5), (255, 0, 0), 14)
        assert near(at(found, 12, 0.4, 0.5), (128, 128, 0), 16)
        assert near(at(found, 12, 0.8, 0.5), (0, 255, 0), 12)
    final = storage.find_final(made["id"])
    assert (final.suffix, probe(final).alpha, probe(final).width) == (".webm", True, 1920)
    projects.delete_media(made["id"])
    assert not final.exists()


def test_an_uploaded_video_with_transparency_gets_a_preview_that_has_it(data):
    from app import ingest
    src = data / "uploads" / f"{'e' * 16}.mov"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=320x180:r=30:d=0.3,format=yuva444p10le",
                    "-c:v", "prores_ks", "-profile:v", "4444", str(src)], check=True)
    assert probe(src).alpha
    ingest._ensure_preview("e" * 16, src)
    deadline = time.time() + 20
    while storage.find_preview("e" * 16) is None and time.time() < deadline:
        time.sleep(0.05)
    made = storage.find_preview("e" * 16)
    assert made.suffix == ".webm" and probe(made).alpha


@pytest.mark.skipif(sys.platform != "darwin", reason="only a Mac makes it")
def test_safari_gets_a_copy_with_transparency(client):
    made = make(client, CLEAR % "canvas,")
    deadline = time.time() + 30
    while (r := client.get(f"/api/media/{made['id']}/light")).status_code != 200 and time.time() < deadline:
        time.sleep(0.1)
    assert r.headers["content-type"] == "video/mp4"
    assert probe(light.light_path(made["id"])).video_codec == "hevc"
