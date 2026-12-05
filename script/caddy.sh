#!/usr/bin/env bash
# script/caddy.sh — run Caddy in front of the build on 8088 (HTTP) and 8443 (HTTPS).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CADDY_HTTP_PORT="${CADDY_HTTP_PORT:-8088}"
export CADDY_HTTPS_PORT="${CADDY_HTTPS_PORT:-8443}"
export CADDY_UPSTREAM="${CADDY_UPSTREAM:-127.0.0.1:3400}"
exec caddy run --config "$ROOT/script/Caddyfile" --adapter caddyfile
