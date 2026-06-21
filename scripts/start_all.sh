#!/usr/bin/env bash
set -euo pipefail

# Resolve project root relative to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

mkdir -p "$ROOT/logs"

echo "Starting backend in the background (logs -> logs/backend.log) ..."
"$SCRIPT_DIR/start_backend.sh" > "$ROOT/logs/backend.log" 2>&1 &
BACKEND_PID=$!

echo "Starting frontend ..."
"$SCRIPT_DIR/start_frontend.sh" &
FRONTEND_PID=$!

# Record PIDs so scripts/stop_all.sh can find them (backend line 1, frontend line 2).
printf '%s\n%s\n' "$BACKEND_PID" "$FRONTEND_PID" > "$ROOT/logs/pids"

# Kill both when this script exits (Ctrl-C, etc.).
cleanup() {
  echo
  echo "Stopping backend (pid $BACKEND_PID) and frontend (pid $FRONTEND_PID) ..."
  kill "$BACKEND_PID" "$FRONTEND_PID" 2>/dev/null || true
  rm -f "$ROOT/logs/pids"
}
trap cleanup INT TERM EXIT

echo "Both running (backend :8000, frontend :5173). Ctrl-C stops both."
wait
