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

echo "Starting FastAPI on http://localhost:8000 ..."
exec uvicorn main:app --reload --host 0.0.0.0 --port 8000
