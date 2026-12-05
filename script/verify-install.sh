#!/usr/bin/env bash
# script/verify-install.sh — prove the installer produces a runnable system.
#
#   bash script/verify-install.sh              config + live MCP + JetBrains
#   bash script/verify-install.sh --config     config checks only
#   bash script/verify-install.sh --probe      live MCP initialize/tools-list
#   bash script/verify-install.sh --jetbrains  JetBrains URL proven live
#
# The default run copies the tree into .zombiecoder/tmp/install-check with
# install.sh --dir, builds only there, starts build/start.js on a free test
# port, proves the MCP handshake, and stops the process again.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${INSTALL_WORK_DIR:-$ROOT/.zombiecoder/tmp/install-check}"
PORT="${INSTALL_TEST_PORT:-3912}"
MODE="all"
case "${1:-}" in
  ""|--all) MODE="all" ;;
  --config) MODE="config" ;;
  --probe) MODE="probe" ;;
  --jetbrains) MODE="jetbrains" ;;
  -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

LOG_DIR="$ROOT/script/.logs"
mkdir -p "$LOG_DIR"
SERVER_PID=""
cleanup() {
  set +e
  if [ -n "$SERVER_PID" ]; then kill "$SERVER_PID" 2>/dev/null; wait "$SERVER_PID" 2>/dev/null; fi
}
trap cleanup EXIT INT TERM

fail() { echo "VERIFY_INSTALL_FAIL $*" >&2; exit 1; }
note() { echo "  ok   $*"; }

free_port() {
  local port="$1"
  node -e 'const net=require("net");const s=net.createServer();s.once("error",()=>process.exit(1));s.once("listening",()=>s.close(()=>process.exit(0)));s.listen(Number(process.argv[1]),"127.0.0.1")' "$port"
}

prepare_install() {
  echo "== install into $WORK (port $PORT) =="
  rm -rf "$WORK"
  bash "$ROOT/install.sh" --dir "$WORK" --port "$PORT" --no-service --no-start
  [ -f "$WORK/build/BUILD_MANIFEST.json" ] || fail "missing build manifest"
  [ -f "$WORK/build/start.js" ] || fail "missing build/start.js"
  [ -f "$WORK/build/.missionbarisal/jetbrains.json" ] || fail "missing build/.missionbarisal/jetbrains.json"
}

validate_config() {
  echo "== config =="
  local jb="$WORK/.missionbarisal/jetbrains.json"
  local local_json="$WORK/config/jetbrains.local.json"
  local oc="$WORK/opencode.json"
  local env="$WORK/.env"

  [ -f "$jb" ] || fail "missing .missionbarisal/jetbrains.json"
  [ -f "$local_json" ] || fail "missing config/jetbrains.local.json"
  [ -f "$oc" ] || fail "missing opencode.json"
  [ -f "$env" ] || fail "missing .env"

  grep -q "http://127.0.0.1:$PORT/mcp" "$jb" || fail "jetbrains.json does not point at the test MCP URL"
  grep -q "http://127.0.0.1:$PORT/mcp" "$local_json" || fail "jetbrains.local.json does not point at the test MCP URL"
  grep -q "http://127.0.0.1:$PORT/mcp" "$oc" || fail "opencode.json does not point at the test MCP URL"
  if grep -R -q '5030' "$WORK/.missionbarisal" "$WORK/config" "$WORK/opencode.json"; then
    fail "stale 5030 endpoint still written"
  fi
  grep -q "^PORT=$PORT$" "$env" || fail ".env PORT is not $PORT"
  if grep -qE '^(GEMINI_API_KEY|GROQ_API_KEY|OPENCODE_API_KEY)=.+' "$env"; then
    fail ".env contains an API key copied from the environment"
  fi
  if grep -R -E -q "\"/home/|'/home/" "$WORK/build" --include='*.js' 2>/dev/null; then
    fail "build/*.js contains a hardcoded absolute /home path literal"
  fi
  note "installer wrote .env, .missionbarisal and opencode.json with port $PORT"
  note "no 5030 endpoint and no copied secret in the generated config"
  echo "INSTALL_CONFIG_OK"
}

wait_for() {
  local url="$1" tries="${2:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS -o /dev/null "$url" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  return 1
}

start_server() {
  echo "== start installed build on $PORT =="
  free_port "$PORT" || fail "port $PORT is already in use"
  (
    cd "$WORK/build"
    export PORT="$PORT"
    export BIND_ADDR="127.0.0.1"
    export APP_URL="http://127.0.0.1:$PORT"
    # MCP_SELF_PORT comes from the generated .env, not from this shell.
    export OCR_MCP_PORT="3941"
    export SCREEN_MCP_PORT="3942"
    export TTS_MCP_PORT="3943"
    exec node start.js --start-all
  ) >"$LOG_DIR/install-server.log" 2>&1 &
  SERVER_PID=$!
  wait_for "http://127.0.0.1:$PORT/api/version" || fail "installed server did not answer /api/version"
  note "installed build answers /api/version"
}

probe_mcp() {
  echo "== MCP handshake =="
  local out
  out="$(node "$ROOT/script/test.mjs" --check=mcp --base "http://127.0.0.1:$PORT")"
  printf '%s\n' "$out"
  local count
  count="$(printf '%s\n' "$out" | sed -n 's/.*tools\/list \([0-9][0-9]*\) tools.*/\1/p' | head -n1)"
  [ -n "$count" ] || fail "could not read the tools/list count"
  [ "$count" -ge 24 ] || fail "tools/list exposed $count tools, need at least 24"
  note "initialize + tools/list returned $count tools"
  echo "INSTALL_MCP_OK"
}

validate_jetbrains() {
  echo "== JetBrains config =="
  node "$ROOT/script/check-configs.mjs" >/dev/null || fail "config templates are invalid"
  grep -q "http://127.0.0.1:$PORT/mcp" "$WORK/config/jetbrains.local.json" \
    || fail "JetBrains block does not target the live port"
  [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null \
    || fail "the probed server is not running"
  curl -fsS -o /dev/null -X POST "http://127.0.0.1:$PORT/mcp" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":3,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"jetbrains-check","version":"1.0"}}}' \
    || fail "JetBrains URL did not answer the MCP POST"
  note "JetBrains block URL answers initialize on the installed build"
  echo "JETBRAINS_LIVE_OK"
}

case "$MODE" in
  config)
    prepare_install
    validate_config
    ;;
  probe)
    prepare_install
    start_server
    probe_mcp
    ;;
  jetbrains)
    prepare_install
    start_server
    validate_jetbrains
    ;;
  all)
    prepare_install
    validate_config
    start_server
    probe_mcp
    validate_jetbrains
    echo "ZC_JETBRAINS_INSTALL_OK"
    ;;
esac
