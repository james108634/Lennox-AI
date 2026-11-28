#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

STARTED_DAEMON=0
DAEMON_PID=""

cleanup() {
  if [ "$STARTED_DAEMON" -eq 1 ] && [ -n "$DAEMON_PID" ]; then
    kill "$DAEMON_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if ! curl -sf http://127.0.0.1:47821/health >/dev/null 2>&1; then
  echo "[Lennox] Starting local daemon on 127.0.0.1:47821..."
  node src/core/daemon.js > logs/daemon.log 2>&1 &
  DAEMON_PID=$!
  STARTED_DAEMON=1

  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:47821/health >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
fi

/usr/bin/python3 src/ui/app.py
