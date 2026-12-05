# Mission Barisal

Cross-editor MCP gateway: one local HTTP endpoint (`/mcp`) that serves the
built-in tool set plus any MCP servers you configure, to JetBrains AI
Assistant, OpenCode, VS Code, or your own client.

The runtime is a clean build artifact. Nothing runs from the source tree once
the build exists, and there are no external npm dependencies.

## Requirements

- Linux or macOS, bash, and git
- Node.js 22.5 or newer (the runtime only uses Node built-ins and `node:sqlite`)
- Port 3000 free (or pass `--port`)

## One-command install

```bash
git clone https://github.com/azurebluezone/md.git
cd md
bash install.sh
```

That command copies the tree to its install location, creates `.env` from
`.env.example`, merges any API keys already exported in your shell, builds
`build/`, writes the JetBrains and OpenCode MCP configs for the real port, and
starts `build/start.js` under `systemd --user` (or `nohup` when systemd is not
available).

Only API keys come from the environment. Everything else has a default:

```bash
export GEMINI_API_KEY=...      # or GROQ_API_KEY / OPENCODE_API_KEY
export ADMIN_TOKEN=...         # optional operator token
bash install.sh
```

You can also run the installer first and edit `.env` afterwards, then restart
the service. A real `.env` is never committed and never copied into the build;
`build/.env` is a symlink back to the install-level file.

### Installer options

| Option | Effect |
| --- | --- |
| `--dir PATH` | Install into `PATH` instead of the current tree |
| `--repo URL` | Clone from `URL` when no local tree is used |
| `--port N` | Public MCP port (default `3000`) |
| `--dry-run` | Print the plan and write nothing |
| `--config-only` | Write `.env` and MCP configs, skip build and service |
| `--no-service` | Use `nohup` instead of `systemd --user` |
| `--no-start` | Build and configure, do not start |

## What runs

Only the artifact runs:

```bash
node <install-dir>/build/start.js --start-all
```

`script/build.mjs` verifies the origin (no bare `require`, no `node_modules`),
copies an explicit whitelist into `build/`, rewrites the self-MCP URL to
`${MCP_SELF_PORT}`, syntax-checks every copied file, and writes
`build/BUILD_MANIFEST.json` with a SHA-256 for each file. Rebuild any time with:

```bash
node script/build.mjs
```

## MCP endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST http://127.0.0.1:3000/mcp` | Streamable HTTP MCP (initialize, tools/list, tools/call) |
| `GET http://127.0.0.1:3000/mcp` | Server-sent event stream |
| `GET http://127.0.0.1:3000/api/version` | Liveness check |
| `ws://127.0.0.1:3000` | Legacy WebSocket transport after `/api/connect` |

## OAuth 2.1 for MCP

`oauth-server.js` is a self-contained authorization server (zero dependencies,
built from Node only, no `node_modules`). MCP clients that require OAuth can
discover it, register themselves, and receive a real Bearer token:

| Endpoint | Standard | Purpose |
| --- | --- | --- |
| `GET /.well-known/oauth-protected-resource/mcp` | RFC 9728 | Resource metadata for `/mcp` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 | Issuer, endpoints, PKCE support |
| `POST /register` | RFC 7591 | Dynamic client registration (DCR) |
| `GET /authorize` | RFC 6749 | Consent page; PKCE S256 is mandatory |
| `POST /token` | RFC 6749 | Authorization code and refresh token grants |
| `POST /revoke` | RFC 7009 | Revoke an access or refresh token |

Security defaults:

- `redirect_uris` must be `https`, or `http` on a loopback host, with no fragment.
- Authorization codes are single use, expire after 60 seconds, and are stored hashed.
- Access and refresh tokens are random 32-byte values stored only as SHA-256 hashes.
- Refresh tokens rotate: the old one is revoked on every exchange.
- Consent requires the live CSRF token; when `ADMIN_TOKEN` is set, the admin token is also required.
- Remote consent is refused unless `ADMIN_TOKEN` is set or `OAUTH_ALLOW_REMOTE_CONSENT=1`.

Environment switches:

| Variable | Default | Effect |
| --- | --- | --- |
| `OAUTH_REQUIRE_TOKEN` | `0` | `1` makes `/mcp` require a Bearer token even for loopback clients |
| `OAUTH_ISSUER` | `APP_URL` | Public issuer used in metadata and token audience |
| `OAUTH_ALLOW_REMOTE_CONSENT` | `0` | `1` allows approval from a non-loopback address when no admin token is set |

Default mode keeps existing editors working: loopback clients and
`ADMIN_TOKEN` holders still reach `/mcp`. Set `OAUTH_REQUIRE_TOKEN=1` when every
MCP client must present a token. A rejected request returns:

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="http://127.0.0.1:3000/.well-known/oauth-protected-resource/mcp", scope="mcp"
```

Real-path proof on the built artifact (discovery, DCR, PKCE, code reuse,
refresh rotation, strict `/mcp`, hash-at-rest):

```bash
node script/oauth-e2e.mjs
```

## JetBrains AI Assistant


JetBrains stores MCP client configuration inside the IDE, not in a repository
file. Add the server once per IDE:

1. Settings, Tools, AI Assistant, Model Context Protocol (MCP).
2. Click Add, choose the HTTP connection type.
3. Paste the block from `config/jetbrains.local.json`:

```json
{
  "mcpServers": {
    "mission-barisal": {
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

4. Click OK, then Apply. If an older `zombie-gateway` entry exists with an empty
   URL, remove it first; that empty entry is what blocks the connection.

If the IDE prefers OAuth over a plain HTTP entry, it now succeeds: the client
registers through `POST /register`, opens the consent page at `/authorize`, and
receives a Bearer token from `/token`. Approve the consent page once. When
`ADMIN_TOKEN` is set, the page asks for that token. See
[OAuth 2.1 for MCP](#oauth-21-for-mcp).

The installer regenerates `config/jetbrains.local.json` for the port you chose.
Official reference: <https://www.jetbrains.com/help/ai-assistant/mcp.html>

## OpenCode

The installer writes a project-level `opencode.json`:

```json
{
  "mcp": {
    "servers": {
      "mission-barisal": {
        "type": "remote",
        "url": "http://127.0.0.1:3000/mcp"
      }
    }
  }
}
```

OpenCode reads this file from the project directory, so it takes precedence
over a user-level entry for that directory.

## VS Code

The installer writes a workspace MCP config at `.vscode/mcp.json`:

```json
{
  "servers": {
    "mission-barisal": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

Open the workspace in VS Code and start the server from the MCP view; the
tools appear under the `mission-barisal` server.

## Verifying an install

```bash
bash script/verify-install.sh              # config + live MCP + JetBrains URL
bash script/verify-install.sh --probe      # initialize and tools/list only
bash script/check-opencode.mjs             # generated OpenCode config
node script/check-log.mjs                  # real SSOT_LOADED and POST /mcp 200 lines
bash script/test.sh                        # clean build + Caddy handshake regression
bash script/verify-release.sh              # the full release gate
bash script/verify-fresh-clone.sh          # clone the remote, build, run, five agents
node script/full-e2e.mjs                   # health, OAuth, MCP JSON + SSE, persona, session, memory, Chromium, push
node script/oauth-e2e.mjs                  # OAuth 2.1 slice on the built artifact
```

`script/full-e2e.mjs` starts the built artifact on a scratch port with a
scratch data directory, drives every layer, and finishes with a real headless
Chromium page that loads the dashboard and fetches live JSON. Use
`--only=health|mcp|stream|persona|session|memory|browser|layers|push` for a
single layer. The script never touches the running port 3000 instance.

`script/verify-install.sh` installs a throwaway copy under
`.zombiecoder/tmp/install-check`, builds it, starts `build/start.js` on a test
port, proves the MCP handshake, and stops it again. It never touches the
running port 3000 instance.

## Service control

```bash
systemctl --user status mission-barisal
systemctl --user restart mission-barisal
journalctl --user -u mission-barisal -f
```

With `--no-service`, the process id is written to `<install-dir>/.service.pid`
and logs go to `<install-dir>/logs/service.log`.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| JetBrains never connects | Remove the empty `zombie-gateway` entry, confirm the URL ends in `/mcp`, click Apply |
| `ECONNREFUSED` on 3000 | `curl http://127.0.0.1:3000/api/version`; inspect the service log |
| Tools list is empty | `POST /mcp` with `initialize` then `tools/list`; see `script/test.mjs --check=mcp` |
| Old port kept | Re-run `bash install.sh`; it rewrites `.missionbarisal` and both MCP configs |
| Build refused | `node script/build.mjs` prints `ORIGIN_VERIFY_FAIL` plus the offending bare `require` |

## Layout

| Path | Role |
| --- | --- |
| `api.js` | HTTP, MCP, SSE, WebSocket and tool implementation |
| `start.js` | Entry point: loads `.env`, boots `api.js` |
| `external mcp/` | Folder-defined external MCP servers |
| `script/` | Build, probes, installer checks, release gate |
| `config/` | JetBrains, OpenCode and systemd templates |
| `build/` | Generated artifact (git-ignored) |

## License

MIT. See `LICENSE`.
