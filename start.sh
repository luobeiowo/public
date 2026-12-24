#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ -x "$SCRIPT_DIR/runtime/node" ]; then
  NODE_BIN="$SCRIPT_DIR/runtime/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "Error: Node.js is not installed or not in PATH. Please install Node.js >= 22." >&2
  exit 1
fi

NODE_RAW_VERSION="$("$NODE_BIN" -v)"
NODE_MAJOR="${NODE_RAW_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"

if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (detected ${NODE_RAW_VERSION})." >&2
  exit 1
fi

if [ ! -f "$SCRIPT_DIR/web/dist/index.html" ] && [ -f "$SCRIPT_DIR/web/package.json" ]; then
  echo "[start.sh] web/dist/index.html not found, building frontend bundle..."
  if ! command -v npm >/dev/null 2>&1; then
    echo "Error: npm is required to build web frontend." >&2
    exit 1
  fi
  if [ ! -d "$SCRIPT_DIR/web/node_modules" ]; then
    npm --prefix "$SCRIPT_DIR/web" install
  fi
  npm --prefix "$SCRIPT_DIR/web" run build
fi

exec "$NODE_BIN" "$SCRIPT_DIR/server/web-bridge.mjs" "$@"
