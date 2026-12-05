#!/usr/bin/env bash
# script/verify-release.sh — the release gate.
#
# Proves, in order: fresh docs without absolute paths, no stale endpoints,
# one-command installer dry-run, generated configs, a real clean-copy install
# with a live MCP handshake, OpenCode config, the real request log, the build
# and Caddy regression, and the git remote state. Prints ZC_RELEASE_OK last.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
fail() { echo "RELEASE_FAIL $*" >&2; exit 1; }

echo "== whole-tree clean scan =="
node script/check-clean.mjs

echo "== docs =="
for f in README.md LICENSE .gitignore docs/QUICK-SETUP.md; do
  [ -f "$f" ] || fail "missing $f"
done
if grep -R -E '/home/|~/Videos' README.md LICENSE .gitignore docs 2>/dev/null; then
  fail "documentation contains an absolute filesystem path"
fi
echo "DOCS_NO_HARDCODED_PATHS"
grep -q 'bash install.sh' README.md || fail "README does not document the one-command install"
echo "INSTALL_DOC_OK"
grep -q 'create a new repository on the command line' docs/QUICK-SETUP.md || fail "quick setup missing repo creation block"
grep -q 'push an existing repository from the command line' docs/QUICK-SETUP.md || fail "quick setup missing existing-repo block"
grep -q 'echo "# md" >> README.md' docs/QUICK-SETUP.md || fail "quick setup missing the README bootstrap line"
echo "QUICK_SETUP_DOC_OK"

echo "== stale docs and configs =="
[ ! -e 'external mcp/README.md' ] || fail "stale external mcp/README.md still present"
if grep -R -q '5030' .missionbarisal 2>/dev/null; then
  fail "a .missionbarisal config still advertises 5030"
fi
echo "NO_STALE_5030"

echo "== installer dry-run =="
bash install.sh --dry-run
bash install.sh --dry-run | grep -q INSTALL_DRY_RUN_OK || fail "dry-run marker missing"
echo "INSTALL_DRY_RUN_OK"

echo "== config templates =="
node script/check-configs.mjs

echo "== clean-copy install + live MCP =="
bash script/verify-install.sh

echo "== opencode config =="
node script/check-opencode.mjs

echo "== request log =="
node script/check-log.mjs

echo "== build and Caddy regression =="
bash script/test.sh

echo "== git =="
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || fail "not a git repository"
git remote get-url origin 2>/dev/null | grep -q 'azurebluezone/md.git' || fail "origin is not azurebluezone/md"
[ "$(git branch --show-current)" = "main" ] || fail "branch is not main"
git rev-parse --verify HEAD >/dev/null 2>&1 || fail "no commit yet"
echo "GIT_REMOTE_OK"
[ -f .zombiecoder/push-result.json ] || fail "push result is not recorded"
grep -q 'azurebluezone/md' .zombiecoder/push-result.json || fail "push result does not mention the remote"
echo "PUSH_ATTEMPT_RECORDED"

echo "ZC_RELEASE_OK"
