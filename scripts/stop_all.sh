#!/usr/bin/env bash
set -euo pipefail

# Resolve project root relative to this script.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PIDFILE="$ROOT/logs/pids"

stopped=0

# 1) Prefer PIDs recorded by start_all.sh.
if [ -f "$PIDFILE" ]; then
  while read -r pid; do
    [ -n "$pid" ] || continue
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null && { echo "Stopped pid $pid"; stopped=1; } || true
    fi
  done < "$PIDFILE"
  rm -f "$PIDFILE"
fi

# 2) Fall back to port-based killing (handles a missing/stale PID file and
#    leftover child processes such as vite spawned under npm).
if command -v lsof >/dev/null 2>&1; then
  for entry in "8000:backend (uvicorn)" "5173:frontend (vite)"; do
    port="${entry%%:*}"; label="${entry#*:}"
    pids="$(lsof -ti tcp:"$port" 2>/dev/null || true)"
    for p in $pids; do
      kill "$p" 2>/dev/null && { echo "Stopped $label on port $port (pid $p)"; stopped=1; } || true
    done
  done
else
  echo "Note: lsof not found — port-based fallback skipped."
fi

[ "$stopped" -eq 1 ] || echo "No running processes found."
