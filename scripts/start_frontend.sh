#!/usr/bin/env bash
set -euo pipefail

# Resolve project root relative to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT/frontend"

# Install deps on first run.
if [ ! -d node_modules ]; then
  echo "Installing frontend dependencies ..."
  npm install
fi

echo "Starting Vite dev server (default http://localhost:5173) ..."
exec npm run dev
