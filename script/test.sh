#!/usr/bin/env bash
# script/test.sh — deterministic release check for the clean build + Caddy path.
#
#   1. verify the origin and assemble build/
#   2. run the built server on 127.0.0.1:3400
#   3. run Caddy in front on 8088 (HTTP) and 8443 (HTTPS)
#   4. prove server, MCP, SSE, WS, client identities directly and through Caddy
#   5. print ZC_BUILD_HANDSHAKE_ALL_OK only when every step passed
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD="$ROOT/build"
BUILD_PORT="${BUILD_PORT:-3400}"
CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-8088}"
CADDY_HTTPS_PORT="${CADDY_HTTPS_PORT:-8443}"
LOG_DIR="$ROOT/script/.logs"
mkdir -p "$LOG_DIR"

SERVER_PID=""
CADDY_PID=""
cleanup() {
  set +e
  [ -n "$CADDY_PID" ] && kill "$CADDY_PID" 2>/dev/null
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null
  wait "$CADDY_PID" 2>/dev/null
  wait "$SERVER_PID" 2>/dev/null
}
trap cleanup EXIT

wait_for() {
  local url="$1" label="$2" tries="${3:-40}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  echo "  FAIL $label did not become ready: $url" >&2
  return 1
}
wait_for_tls() {
  local url="$1" label="$2" tries="${3:-40}"
  for _ in $(seq 1 "$tries"); do
    if curl -kfsS -o /dev/null "$url" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  echo "  FAIL $label did not become ready: $url" >&2
  return 1
}

echo "== 1. build =="
node "$ROOT/script/build.mjs"
test -f "$BUILD/BUILD_MANIFEST.json" || { echo "FAIL no build manifest"; exit 1; }
echo "BUILD_MANIFEST_OK"

echo "== 2. run build on $BUILD_PORT =="
(
  cd "$BUILD"
  export PORT="$BUILD_PORT"
  export BIND_ADDR="127.0.0.1"
  export APP_URL="http://127.0.0.1:$BUILD_PORT"
  export MCP_SELF_PORT="$BUILD_PORT"
  export OCR_MCP_PORT="3401"
  export SCREEN_MCP_PORT="3402"
  export TTS_MCP_PORT="3403"
  exec node start.js --start-all -s
) >"$LOG_DIR/server.log" 2>&1 &
SERVER_PID=$!
wait_for "http://127.0.0.1:$BUILD_PORT/api/version" "build server"
echo "BUILD_SERVER_OK"

echo "== 3. caddy on $CADDY_HTTP_PORT / $CADDY_HTTPS_PORT =="
CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
CADDY_HTTPS_PORT="$CADDY_HTTPS_PORT" \
CADDY_UPSTREAM="127.0.0.1:$BUILD_PORT" \
caddy run --config "$ROOT/script/Caddyfile" --adapter caddyfile \
  >"$LOG_DIR/caddy.log" 2>&1 &
CADDY_PID=$!
wait_for "http://127.0.0.1:$CADDY_HTTP_PORT/api/version" "caddy http"
wait_for_tls "https://localhost:$CADDY_HTTPS_PORT/api/version" "caddy https"
echo "CADDY_HTTP_OK"
echo "CADDY_HTTPS_OK"

echo "== 4. direct handshakes =="
node "$ROOT/script/test.mjs" --check=mcp --base "http://127.0.0.1:$BUILD_PORT"
node "$ROOT/script/test.mjs" --check=sse --base "http://127.0.0.1:$BUILD_PORT"
node "$ROOT/script/test.mjs" --check=ws  --base "http://127.0.0.1:$BUILD_PORT"
node "$ROOT/script/test.mjs" --check=clients --base "http://127.0.0.1:$BUILD_PORT"

echo "== 5. handshakes through Caddy =="
node "$ROOT/script/test.mjs" --check=mcp --base "https://localhost:$CADDY_HTTPS_PORT" --insecure
echo "MCP_CADDY_OK"
node "$ROOT/script/test.mjs" --check=caddy --base "https://localhost:$CADDY_HTTPS_PORT" --insecure

echo "ZC_BUILD_HANDSHAKE_ALL_OK"
