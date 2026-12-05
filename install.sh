#!/usr/bin/env bash
# install.sh — one command to install, configure and start Mission Barisal.
#
#   bash install.sh                 install in place, build, configure, start
#   bash install.sh --dir PATH      install from this tree into PATH
#   bash install.sh --repo URL      git clone source when no local tree is used
#   bash install.sh --port 3000     public port for the MCP gateway
#   bash install.sh --dry-run       show the plan, write nothing
#   bash install.sh --config-only   write config/env only, no build or service
#   bash install.sh --no-service    skip systemd, start with nohup
#   bash install.sh --no-start      configure and build, do not start
#
# Only API keys are read from the environment; every other value has a default.
# The running service always executes the built artifact <dir>/build/start.js.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_REPO="https://github.com/azurebluezone/md.git"
REPO_URL="${REPO_URL:-$DEFAULT_REPO}"
MCP_PORT="${MCP_PORT:-${PORT:-3000}}"

DIR=""
SOURCE_DIR=""
DRY_RUN=0
CONFIG_ONLY=0
NO_SERVICE=0
NO_START=0

usage() {
  sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir) DIR="${2:-}"; shift 2 ;;
    --source) SOURCE_DIR="${2:-}"; shift 2 ;;
    --repo) REPO_URL="${2:-}"; shift 2 ;;
    --port) MCP_PORT="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --config-only) CONFIG_ONLY=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '[install] %s\n' "$*"; }
die() { printf '[install] ERROR %s\n' "$*" >&2; exit 1; }

NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || die "node is not installed; install Node.js 22.5 or newer first"
"$NODE_BIN" -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)' \
  || die "Node.js 22.5+ is required, found $("$NODE_BIN" -v)"

# ── Resolve the source tree ────────────────────────────────────
if [ -n "$SOURCE_DIR" ]; then
  SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"
else
  SOURCE_DIR="$SCRIPT_DIR"
fi

# ── Resolve the install directory ───────────────────────────────
if [ -n "$DIR" ]; then
  INSTALL_DIR="$DIR"
elif [ -f "$SOURCE_DIR/api.js" ]; then
  INSTALL_DIR="$SOURCE_DIR"
else
  INSTALL_DIR="$HOME/.local/share/mission-barisal"
fi

MCP_URL="http://127.0.0.1:$MCP_PORT/mcp"

if [ "$DRY_RUN" = 1 ]; then
  log "dry-run: source=$SOURCE_DIR"
  log "dry-run: install=$INSTALL_DIR"
  log "dry-run: repo=$REPO_URL"
  log "dry-run: build=node script/build.mjs then $INSTALL_DIR/build/start.js"
  log "dry-run: mcp=$MCP_URL"
  log "dry-run: service=$([ "$NO_SERVICE" = 1 ] && echo nohup || echo 'systemd --user')"
  log "dry-run: config=$INSTALL_DIR/.missionbarisal and $INSTALL_DIR/opencode.json"
  echo "INSTALL_DRY_RUN_OK"
  exit 0
fi

mkdir -p "$INSTALL_DIR"
INSTALL_DIR="$(cd "$INSTALL_DIR" && pwd)"

# ── Copy or clone the source ───────────────────────────────────
copy_tree() {
  local src="$1" dst="$2"
  mkdir -p "$dst"
  local files=(
    api.js start.js mcp-client.js external-mcp.js port-runtime.js note-store.js
    domain-config.js PERSONAS.md install.sh .env.example README.md LICENSE .gitignore
    opencode.json
  )
  local dirs=(public skills "external mcp" script config docs)
  local f d
  for f in "${files[@]}"; do
    [ -e "$src/$f" ] && cp -a "$src/$f" "$dst/$f"
  done
  for d in "${dirs[@]}"; do
    [ -d "$src/$d" ] && cp -a "$src/$d" "$dst/$d"
  done
  rm -rf "$dst/build" "$dst/data" "$dst/logs" "$dst/cache" "$dst/script/.logs" \
    "$dst/.zombiecoder" "$dst/.missionbarisal" "$dst/.git" "$dst/.idea" "$dst/.vscode"
}

if [ "$INSTALL_DIR" != "$SOURCE_DIR" ]; then
  if [ -f "$SOURCE_DIR/api.js" ]; then
    log "copying $SOURCE_DIR -> $INSTALL_DIR"
    copy_tree "$SOURCE_DIR" "$INSTALL_DIR"
  elif [ -d "$INSTALL_DIR/.git" ]; then
    log "updating existing clone $INSTALL_DIR"
    git -C "$INSTALL_DIR" pull --ff-only
  else
    log "cloning $REPO_URL -> $INSTALL_DIR"
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  fi
else
  log "installing in place at $INSTALL_DIR"
fi

[ -f "$INSTALL_DIR/api.js" ] || die "source tree has no api.js at $INSTALL_DIR"
[ -f "$INSTALL_DIR/script/build.mjs" ] || die "source tree has no script/build.mjs"
[ -f "$INSTALL_DIR/.env.example" ] || die "source tree has no .env.example"

# ── Environment: placeholders + API keys from the current shell ─
ENV_CHANGED=0
set_env_default() {
  local file="$1" key="$2" value="$3" current
  [ -n "${value:-}" ] || return 0
  current="$(grep -m1 "^${key}=" "$file" 2>/dev/null | cut -d= -f2- || true)"
  [ -n "$current" ] && return 0
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    KEY="$key" VALUE="$value" awk '
      BEGIN { k=ENVIRON["KEY"]; v=ENVIRON["VALUE"] }
      $0 ~ "^" k "=" { print k "=" v; next }
      { print }
    ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >>"$file"
  fi
  ENV_CHANGED=1
}

set_env_force() {
  local file="$1" key="$2" value="$3" current
  current="$(grep -m1 "^${key}=" "$file" 2>/dev/null | cut -d= -f2- || true)"
  [ "$current" = "$value" ] && return 0
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    KEY="$key" VALUE="$value" awk '
      BEGIN { k=ENVIRON["KEY"]; v=ENVIRON["VALUE"] }
      $0 ~ "^" k "=" { print k "=" v; next }
      { print }
    ' "$file" >"$file.tmp" && mv "$file.tmp" "$file"
  else
    printf '%s=%s\n' "$key" "$value" >>"$file"
  fi
  ENV_CHANGED=1
}

write_env() {
  local dir="$1" port="$2" file
  file="$dir/.env"
  if [ ! -f "$file" ]; then
    cp "$dir/.env.example" "$file"
    ENV_CHANGED=1
    log "created .env from .env.example (fill only the API keys you use)"
  else
    mkdir -p "$dir/.zombiecoder"
    cp "$file" "$dir/.zombiecoder/env.bak"
  fi
  set_env_force "$file" PORT "$port"
  set_env_default "$file" BIND_ADDR "127.0.0.1"
  set_env_force "$file" APP_URL "http://127.0.0.1:$port"
  set_env_force "$file" MCP_SELF_PORT "$port"

  local key value
  for key in \
    GEMINI_API_KEY GROQ_API_KEY OPENCODE_API_KEY ADMIN_TOKEN \
    GEMINI_BASE GROQ_BASE OPENCODE_BASE; do
    value="${!key:-}"
    set_env_default "$file" "$key" "$value"
  done
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    value="${!key:-}"
    set_env_default "$file" "$key" "$value"
  done < <(compgen -e | grep -E '^CUSTOM_PROVIDER_[0-9]+_(NAME|URL|KEY|TYPE|MODELS|PRIORITY)$' || true)

  if [ "$ENV_CHANGED" = 0 ] && [ -f "$dir/.zombiecoder/env.bak" ]; then
    rm -f "$dir/.zombiecoder/env.bak"
  fi
}

# ── Config files with the real URL, never a dead legacy port ───
write_configs() {
  local dir="$1" port="$2" url="http://127.0.0.1:$2/mcp" now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  rm -rf "$dir/.missionbarisal"
  mkdir -p "$dir/.missionbarisal" "$dir/config"

  cat >"$dir/.missionbarisal/jetbrains.json" <<JSON
{
  "editor": "jetbrains",
  "transport": "streamable-http",
  "mcp": { "url": "$url" },
  "settings": {
    "mission-barisal.serverUrl": "$url",
    "mission-barisal.agentMode": "mission"
  },
  "lastUpdated": "$now"
}
JSON

  cat >"$dir/.missionbarisal/mcp-config.json" <<JSON
{
  "name": "Mission Barisal Gateway",
  "transport": { "type": "streamable-http", "url": "$url" },
  "endpoints": {
    "http": "$url",
    "uds": ".zombiecoder/mcp.sock"
  },
  "timeout": 300000,
  "lastUpdated": "$now"
}
JSON

  cat >"$dir/.missionbarisal/editor-config.json" <<JSON
{
  "version": "1.0",
  "global": {
    "serverUrl": "$url",
    "udsPath": ".zombiecoder/mcp.sock",
    "agentMode": "mission",
    "autoConnect": true
  },
  "editors": {
    "vscode": { "transport": ["http", "uds", "ws"] },
    "jetbrains": { "transport": ["http"] },
    "opencode": { "transport": ["http"] }
  },
  "lastUpdated": "$now"
}
JSON

  # Ready-to-paste JetBrains block with the resolved URL.
  sed "s|\${MCP_PORT}|$port|g" "$dir/config/jetbrains.mcp.json" \
    >"$dir/config/jetbrains.local.json"
  # Project-level OpenCode config with the resolved URL.
  sed "s|\${MCP_PORT}|$port|g" "$dir/config/opencode.mcp.json" \
    >"$dir/opencode.json"
  # VS Code workspace MCP config with the resolved URL.
  mkdir -p "$dir/.vscode"
  sed "s|\${MCP_PORT}|$port|g" "$dir/config/vscode.mcp.json" \
    >"$dir/.vscode/mcp.json"
}

# ── Build (always) and mirror the configs next to the artifact ──
build_artifact() {
  local dir="$1"
  log "building the clean artifact"
  node "$dir/script/build.mjs"
  [ -f "$dir/build/BUILD_MANIFEST.json" ] || die "build did not produce build/BUILD_MANIFEST.json"
  [ -f "$dir/build/start.js" ] || die "build did not produce build/start.js"
  mkdir -p "$dir/build/.missionbarisal"
  cp -a "$dir/.missionbarisal/." "$dir/build/.missionbarisal/"
}

# ── Service: systemd --user, or nohup fallback ─────────────────
write_service() {
  local dir="$1" unit_dir unit_file
  unit_dir="$HOME/.config/systemd/user"
  unit_file="$unit_dir/mission-barisal.service"
  mkdir -p "$unit_dir"
  sed -e "s|{{INSTALL_DIR}}|$dir|g" -e "s|{{NODE_BIN}}|$NODE_BIN|g" \
    "$dir/config/mission-barisal.service.tpl" >"$unit_file"
  log "service unit: $unit_file"
}

start_service() {
  local dir="$1"
  if [ "$NO_SERVICE" = 0 ] && command -v systemctl >/dev/null 2>&1 \
    && systemctl --user daemon-reload >/dev/null 2>&1; then
    systemctl --user enable --now mission-barisal
    log "started systemd --user unit mission-barisal (build/start.js)"
    return
  fi
  mkdir -p "$dir/logs"
  ( cd "$dir/build" && nohup node start.js --start-all >"$dir/logs/service.log" 2>&1 & echo $! >"$dir/.service.pid" )
  log "started nohup process $(cat "$dir/.service.pid") (build/start.js)"
}

# ── Run ────────────────────────────────────────────────────────
write_env "$INSTALL_DIR" "$MCP_PORT"
write_configs "$INSTALL_DIR" "$MCP_PORT" "$MCP_URL"

if [ "$CONFIG_ONLY" = 0 ]; then
  build_artifact "$INSTALL_DIR"
fi

if [ "$NO_SERVICE" = 0 ]; then
  write_service "$INSTALL_DIR"
fi

if [ "$CONFIG_ONLY" = 0 ] && [ "$NO_START" = 0 ]; then
  start_service "$INSTALL_DIR"
fi

printf '\nMCP_URL=%s\n' "$MCP_URL"
printf 'JETBRAINS_CONFIG=%s\n' "$INSTALL_DIR/config/jetbrains.local.json"
printf 'OPENCODE_CONFIG=%s\n' "$INSTALL_DIR/opencode.json"
printf 'BUILD_RUNTIME=%s\n' "$INSTALL_DIR/build/start.js"
printf 'INSTALL_OK\n'
