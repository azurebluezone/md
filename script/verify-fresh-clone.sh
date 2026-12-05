#!/usr/bin/env bash
# script/verify-fresh-clone.sh — end-to-end proof from the pushed remote.
#
#   bash script/verify-fresh-clone.sh              clone, build, run, editors, agents
#   bash script/verify-fresh-clone.sh --clone      clone and compare HEAD only
#   bash script/verify-fresh-clone.sh --build      install and build the clone
#   bash script/verify-fresh-clone.sh --run        reset and start the fresh build
#   bash script/verify-fresh-clone.sh --editors    validate VS Code and OpenCode configs
#   bash script/verify-fresh-clone.sh --agents     five agent identities, real tool call
#   bash script/verify-fresh-clone.sh --jetbrains  JetBrains URL live handshake
#
# The clone lives under .zombiecoder/fresh-clone and runs on port 3920, so the
# existing instance on port 3000 is never touched. Only a successful default
# run prints FRESH_CLONE_E2E_OK.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE="${FRESH_REMOTE:-https://github.com/azurebluezone/md.git}"
CLONE="${FRESH_CLONE_DIR:-$ROOT/.zombiecoder/fresh-clone}"
PORT="${FRESH_PORT:-3920}"
LOG_DIR="$ROOT/script/.logs"
LOG="$LOG_DIR/fresh-clone-server.log"
BUILD_LOG="$LOG_DIR/fresh-clone-build.log"
PIDFILE="$CLONE/.server.pid"
mkdir -p "$LOG_DIR"

MODE="all"
case "${1:-}" in
  ""|--all) MODE="all" ;;
  --clone) MODE="clone" ;;
  --build) MODE="build" ;;
  --run) MODE="run" ;;
  --editors) MODE="editors" ;;
  --agents) MODE="agents" ;;
  --jetbrains) MODE="jetbrains" ;;
  -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "unknown argument: $1" >&2; exit 2 ;;
esac

SERVER_PID=""
fail() { echo "FRESH_CLONE_FAIL $*" >&2; exit 1; }
note() { echo "  ok   $*"; }

stop_server() {
  set +e
  if [ -f "$PIDFILE" ]; then
    local pid
    pid="$(cat "$PIDFILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; fi
    rm -f "$PIDFILE"
  fi
  if command -v fuser >/dev/null 2>&1; then fuser -k "$PORT/tcp" 2>/dev/null; fi
}
cleanup() { SERVER_PID=""; stop_server; }
trap cleanup EXIT INT TERM

port_free() {
  node -e 'const net=require("net");const s=net.createServer();s.once("error",()=>process.exit(1));s.once("listening",()=>s.close(()=>process.exit(0)));s.listen(Number(process.argv[1]),"127.0.0.1")' "$PORT"
}

clone_fresh() {
  echo "== clone $REMOTE =="
  rm -rf "$CLONE"
  mkdir -p "$(dirname "$CLONE")"
  git clone --depth 1 "$REMOTE" "$CLONE" >/dev/null 2>&1 || fail "git clone failed"
  local head remote_head
  head="$(git -C "$CLONE" rev-parse HEAD)"
  remote_head="$(git ls-remote "$REMOTE" refs/heads/main | cut -f1)"
  [ -n "$head" ] || fail "clone has no HEAD"
  [ "$head" = "$remote_head" ] || fail "clone HEAD $head != remote main $remote_head"
  note "clone HEAD $head equals remote main"
  echo "FRESH_CLONE_OK"
}

ensure_clone() {
  [ -d "$CLONE/.git" ] || clone_fresh >/dev/null
}

build_fresh() {
  ensure_clone
  echo "== install and build the fresh clone =="
  ( cd "$CLONE" && bash install.sh --port "$PORT" --no-service --no-start ) >"$BUILD_LOG" 2>&1 || {
    tail -n 25 "$BUILD_LOG" >&2
    fail "install/build failed"
  }
  [ -f "$CLONE/build/start.js" ] || fail "no build/start.js"
  [ -f "$CLONE/build/BUILD_MANIFEST.json" ] || fail "no BUILD_MANIFEST.json"
  grep -q "^MCP_SELF_PORT=$PORT$" "$CLONE/.env" || fail ".env MCP_SELF_PORT is not $PORT"
  [ -f "$CLONE/.vscode/mcp.json" ] || fail "no .vscode/mcp.json"
  [ -f "$CLONE/opencode.json" ] || fail "no opencode.json"
  note "fresh build and editor configs are ready"
  echo "FRESH_BUILD_OK"
}

ensure_build() {
  [ -f "$CLONE/build/start.js" ] && [ -f "$CLONE/.vscode/mcp.json" ] || build_fresh
}

wait_for() {
  for _ in $(seq 1 80); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/version" 2>/dev/null; then return 0; fi
    sleep 0.25
  done
  return 1
}

start_server() {
  ensure_clone
  stop_server
  port_free || fail "port $PORT is already in use"
  echo "== reset and start the fresh server on $PORT =="
  (
    cd "$CLONE/build"
    exec node start.js --start-all
  ) >"$LOG" 2>&1 &
  SERVER_PID=$!
  echo "$SERVER_PID" >"$PIDFILE"
  wait_for || { tail -n 25 "$LOG" >&2; fail "fresh server did not answer /api/version"; }
  note "fresh server answers /api/version"
  echo "FRESH_SERVER_OK"
}

run_agents() {
  node "$ROOT/script/e2e-agents.mjs" --base "http://127.0.0.1:$PORT" \
    --clients "mission-barisal,vscode-agent-host,opencode,jetbrains,probe"
}

run_jetbrains() {
  local url="http://127.0.0.1:$PORT/mcp"
  grep -q "$url" "$CLONE/config/jetbrains.local.json" || fail "JetBrains config does not target $url"
  node "$ROOT/script/e2e-agents.mjs" --base "http://127.0.0.1:$PORT" --clients "jetbrains" >/dev/null
  note "JetBrains url answers initialize, tools/list and tools/call"
  echo "JETBRAINS_FRESH_OK"
}

case "$MODE" in
  clone)
    clone_fresh
    ;;
  build)
    build_fresh
    ;;
  run)
    ensure_build
    start_server
    ;;
  editors)
    ensure_build
    node "$ROOT/script/check-editors.mjs" --dir "$CLONE"
    ;;
  agents)
    ensure_build
    start_server
    run_agents
    ;;
  jetbrains)
    ensure_build
    start_server
    run_jetbrains
    ;;
  all)
    clone_fresh
    build_fresh
    node "$ROOT/script/check-editors.mjs" --dir "$CLONE"
    start_server
    run_agents
    run_jetbrains
    stop_server
    echo "FRESH_CLONE_E2E_OK"
    ;;
esac
