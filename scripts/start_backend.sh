#!/usr/bin/env bash
set -euo pipefail

# Resolve project root relative to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT/backend"

# Create the virtualenv on first run.
if [ ! -d .venv ]; then
  echo "Creating virtualenv at backend/.venv ..."
  python3 -m venv .venv
fi

# Activate (OS-aware: Windows uses Scripts/, everything else bin/).
if [ -f .venv/Scripts/activate ]; then
  source .venv/Scripts/activate
else
  source .venv/bin/activate
fi

# Install dependencies.
if [ -f requirements.txt ]; then
  pip install -q -r requirements.txt
elif [ -f pyproject.toml ]; then
  pip install -q -e .
fi

# Seed .env from the example if present.
if [ -f .env.example ] && [ ! -f .env ]; then
  cp .env.example .env
  echo "Copied .env.example -> .env  (review it before relying on it)"
fi

# Bind to localhost by default; a file-reading dev tool should not be
# LAN-reachable by accident. Set HOST=0.0.0.0 to deliberately expose it.
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-8000}"
echo "Starting FastAPI on http://${HOST}:${PORT} ..."
exec uvicorn main:app --reload --host "$HOST" --port "$PORT"
