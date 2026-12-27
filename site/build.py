"""Build the site into site/dist.

    pip install markdown && python site/build.py [address]

The skill and the guide are taken from the repository, so the site never says anything else than they do.
"""
import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import markdown

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DIST = HERE / "dist"
BASE = (sys.argv[1] if len(sys.argv) > 1 else "https://vorniches.github.io/cutstorm").rstrip("/")
# Proof for IndexNow, which tells Bing and others about changes. It is public by design.
INDEXNOW_KEY = "7c1f0b6a94e24d1fb2a35d0c8e6f4a19"


def changed(*paths):
    """The day of the last commit that touched them."""
    done = subprocess.run(["git", "log", "-1", "--format=%cs", "--", *map(str, paths)], cwd=ROOT, capture_output=True, text=True)
    return done.stdout.strip() or "2026-12-27"


def write(path, text):
    out = DIST / path
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text.replace("{{BASE}}", BASE))


def links(text):
    """What the guide links to in the repository, for a reader who is not there."""
    text = text.replace("(../site/examples/", f"({BASE}/examples/").replace("(../skills/cutstorm/SKILL.md", f"({BASE}/SKILL.md")
    return text.replace("(../README.md", "(https://github.com/vorniches/cutstorm/blob/master/README.md")


def guide(text):
    html = markdown.markdown(text, extensions=["fenced_code", "tables", "toc"])
    return f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>How an AI agent makes a video with Cut/Storm: the API step by step</title>
<meta name="description" content="From a script to a finished video, or from a link to a clip: every step of the Cut/Storm API with its request and its answer.">
<link rel="canonical" href="{BASE}/agents/"><link rel="alternate" type="text/markdown" href="{BASE}/agents.md">
<link rel="icon" href="../media/icon-32.png"><link rel="stylesheet" href="../style.css"></head>
<body><main class="doc"><a href="../"><img src="../media/logo-dark.png" alt="Cut/Storm" width="240" height="40"></a>
{html}</main></body></html>"""


def main():
    shutil.rmtree(DIST, ignore_errors=True)
    shutil.copytree(HERE / "media", DIST / "media")
    skill = (ROOT / "skills/cutstorm/SKILL.md").read_text()
    front = re.match(r"---\n(.*?)\n---\n", skill, re.S)[1]
    description = re.search(r"^description: (.+)$", front, re.M)[1]
    assert len(description) <= 1024, "the description of a skill has at most 1024 characters"
    for name in ("index.html", "llms.txt", "robots.txt"):
        write(name, (HERE / name).read_text().replace("{{DATE}}", changed(HERE / "media/trailer.mp4")))
    for name in ("style.css", "page.js"):
        shutil.copy(HERE / name, DIST / name)
    write("SKILL.md", skill)
    write(".well-known/agent-skills/cutstorm/SKILL.md", skill)
    write(".well-known/agent-skills/index.json", json.dumps({
        "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        "skills": [{"name": "cutstorm", "type": "skill-md", "description": description, "url": "cutstorm/SKILL.md",
                    "digest": "sha256:" + hashlib.sha256((DIST / "SKILL.md").read_bytes()).hexdigest()}],
    }, indent=2) + "\n")
    shutil.copytree(HERE / "examples", DIST / "examples")
    text = (ROOT / "docs/agents.md").read_text()
    text = links(text)
    write("agents.md", text)
    write("agents/index.html", guide(text))
    pages = {"/": changed(HERE), "/agents/": changed(ROOT / "docs/agents.md")}
    write("sitemap.xml", '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
          + "".join(f"  <url><loc>{BASE}{p}</loc><lastmod>{d}</lastmod></url>\n" for p, d in pages.items()) + "</urlset>\n")
    write(f"{INDEXNOW_KEY}.txt", INDEXNOW_KEY)
    write(".nojekyll", "")
    print(DIST, sum(f.stat().st_size for f in DIST.rglob("*") if f.is_file()) // 1024, "KB")


main()
