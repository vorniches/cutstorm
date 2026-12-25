#!/usr/bin/env bash
# Run Cut/Storm without Docker (macOS or Linux) with the same layout as the container:
# data in ./data, the curated fonts in ./data/fonts, the built frontend from frontend/dist.
# Needs the backend virtualenv in ./.venv and ffmpeg on PATH. Listens on 127.0.0.1:${PORT:-8000}, and for paired
# phones on ${PHONE_PORT:-8001}.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/data"
mkdir -p "$DATA/uploads" "$DATA/outputs" "$DATA/models"
# Fonts are part of the editor and the export; fetch them once like the image build does.
if [ ! -f "$DATA/fonts/.complete" ]; then
  bash "$ROOT/fonts/build.sh" "$DATA/fonts"
  touch "$DATA/fonts/.complete"
fi
# Built on the first run, and again when an update changed it.
if [ ! -f "$ROOT/frontend/dist/index.html" ] || \
   [ -n "$(find "$ROOT/frontend/src" "$ROOT/frontend/index.html" "$ROOT/frontend/package-lock.json" -newer "$ROOT/frontend/dist/index.html" -print -quit)" ]; then
  (cd "$ROOT/frontend" && npm install && npm run build)
fi
export UPLOADS_DIR="$DATA/uploads" OUTPUTS_DIR="$DATA/outputs" MODELS_DIR="$DATA/models" \
  STATIC_DIR="$ROOT/frontend/dist" FONTS_DIR="$DATA/fonts" FONTS_MANIFEST="$ROOT/fonts/manifest.json" \
  WHISPER_MODEL="${WHISPER_MODEL:-large-v3}" WHISPER_COMPUTE="${WHISPER_COMPUTE:-int8}" WHISPER_DEVICE="${WHISPER_DEVICE:-cpu}"
cd "$ROOT/backend"
exec "$ROOT/.venv/bin/uvicorn" app.main:app --host 127.0.0.1 --port "${PORT:-8000}"
