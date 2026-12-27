# Cut/Storm for agents

**To make or edit a video for somebody:** follow [skills/cutstorm/SKILL.md](skills/cutstorm/SKILL.md). It goes from a script, a link or a file to a finished video. [docs/agents.md](docs/agents.md) shows every request with its answer, the [README](README.md) has the project format and the rest.

**To change Cut/Storm itself:**

- `backend/` is FastAPI with ffmpeg and Whisper, `frontend/` is React with Vite, `site/` is the website.
- Backend tests: `cd backend && ../.venv/bin/python -m pytest tests/`. They need the built frontend.
- Browser tests: `cd frontend && npm run build && PYTHON=../.venv/bin/python npx playwright test`.
- The website: `pip install markdown && python site/build.py`. It takes the skill and the guide from the repository, so change them there.
- When the API changes, change `docs/agents.md` and the skill with it.
- The watermark is switched by a person in Settings. The API refuses it, keep it that way.
