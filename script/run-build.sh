#!/usr/bin/env bash
# script/run-build.sh — run the assembled build (not the scattered origin tree).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="$ROOT/build"
BUILD_PORT="${BUILD_PORT:-3400}"
export PORT="$BUILD_PORT"
export BIND_ADDR="${BIND_ADDR:-127.0.0.1}"
export APP_URL="${APP_URL:-http://127.0.0.1:$BUILD_PORT}"
export MCP_SELF_PORT="$BUILD_PORT"
cd "$BUILD"
exec node start.js --start-all -s
