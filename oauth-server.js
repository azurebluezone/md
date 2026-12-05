"use strict";
// oauth-server.js — OAuth 2.1 authorization server for the MCP endpoint.
//
// Zero external dependencies (node built-ins only). Implements the parts of
// the MCP authorization spec that real clients (JetBrains, VS Code, Cursor)
// need in order to self-register and obtain a Bearer token:
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /register                                     RFC 7591 (DCR)
//   GET  /authorize                                    RFC 6749 + PKCE
//   POST /authorize                                    consent decision
//   POST /token                                        code + refresh grant
//   POST /revoke                                       RFC 7009
//
// Security properties enforced here:
//   * redirect_uri must be https, or http on a loopback host, with no fragment
//   * PKCE S256 is mandatory; plain is rejected
//   * authorization codes are single use, expire in 60s, and are stored hashed
//   * access/refresh tokens are random 32-byte values stored only as sha256
//   * refresh tokens rotate; the previous token is revoked
//   * consent requires the live CSRF token and, when ADMIN_TOKEN is set, the
//     admin token itself; remote consent is denied by default
//   * registration/token endpoints are rate limited per client address

const crypto = require("crypto");

const CODE_TTL_MS = 60 * 1000;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const MAX_REDIRECT_URIS = 5;
const DEFAULT_SCOPE = "mcp";

const state = {
  db: null,
  log: () => {},
  issuer: "",
  strict: false,
  ready: false,
  memory: null,
  pending: new Map(), // consent_id -> pending request (in-memory, 10 min)
  rate: new Map(),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function randomToken(bytes) {
  return crypto.randomBytes(bytes || 32).toString("base64url");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  try {
    return crypto.timingSafeEqual(x, y);
  } catch (_) {
    return false;
  }
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isLoopbackAddress(addr) {
  const a = String(addr || "");
  return (
    a === "127.0.0.1" ||
    a === "::1" ||
    a === "::ffff:127.0.0.1" ||
    a.startsWith("127.")
  );
}

function validRedirectUri(uri) {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048) return false;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch (_) {
    return false;
  }
  if (parsed.hash) return false; // RFC 6749 section 3.1.2
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function baseUrl(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "http")
    .split(",")[0]
    .trim();
  const host = req.headers.host || "127.0.0.1:" + (process.env.PORT || "3000");
  return (proto === "https" ? "https" : "http") + "://" + host;
}

function issuerFor(req) {
  return (state.issuer || baseUrl(req)).replace(/\/$/, "");
}

function resourceFor(req) {
  return issuerFor(req) + "/mcp";
}

function grantScope(requested) {
  // Keep the scope space small and explicit; unknown scopes are dropped.
  const wanted = String(requested || "").split(/\s+/).filter(Boolean);
  const allowed = wanted.filter((s) => s === DEFAULT_SCOPE || s === "tools");
  if (allowed.length === 0) return DEFAULT_SCOPE;
  return Array.from(new Set(allowed)).join(" ");
}

function readBody(req, limit) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > (limit || 256 * 1024)) {
        req.destroy();
        resolve("");
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

async function parseParams(req) {
  const type = String(req.headers["content-type"] || "");
  const raw = await readBody(req);
  if (!raw) return {};
  if (type.includes("application/json")) {
    try {
      return JSON.parse(raw) || {};
    } catch (_) {
      return {};
    }
  }
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = v;
  return out;
}

function json(res, status, body, extraHeaders) {
  const text = JSON.stringify(body);
  res.writeHead(status, Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
    "Pragma": "no-cache",
  }, extraHeaders || {}));
  res.end(text);
}

function html(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

// ---------------------------------------------------------------------------
// Rate limiting (per client address, in-memory)
// ---------------------------------------------------------------------------

function rateLimited(req, bucket, max, windowMs) {
  const key = bucket + ":" + (req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "unknown");
  const now = Date.now();
  const entry = state.rate.get(key);
  if (!entry || entry.reset <= now) {
    state.rate.set(key, { count: 1, reset: now + windowMs });
    if (state.rate.size > 2000) {
      for (const [k, v] of state.rate) if (v.reset <= now) state.rate.delete(k);
    }
    return false;
  }
  entry.count += 1;
  return entry.count > max;
}

// ---------------------------------------------------------------------------
// Storage: SQLite when available, memory fallback otherwise
// ---------------------------------------------------------------------------

function createMemoryStore() {
  return {
    kind: "memory",
    clients: new Map(),
    codes: new Map(),
    tokens: new Map(),
  };
}

function createSqlStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY,
      client_secret_hash TEXT,
      client_name TEXT,
      redirect_uris TEXT NOT NULL,
      auth_method TEXT NOT NULL,
      grant_types TEXT,
      created_at INTEGER DEFAULT 0,
      last_used_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      code_challenge_method TEXT NOT NULL,
      scope TEXT,
      resource TEXT,
      expires_at INTEGER DEFAULT 0,
      used INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope TEXT,
      resource TEXT,
      parent_hash TEXT,
      created_at INTEGER DEFAULT 0,
      expires_at INTEGER DEFAULT 0,
      revoked INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_parent ON oauth_tokens(parent_hash);
  `);

  return {
    kind: "sqlite",
    addClient(c) {
      db.prepare(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, auth_method, grant_types, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        c.client_id, c.client_secret_hash || null, c.client_name || "",
        JSON.stringify(c.redirect_uris), c.auth_method,
        JSON.stringify(c.grant_types || ["authorization_code"]),
        c.created_at, 0
      );
    },
    getClient(clientId) {
      const row = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId);
      if (!row) return null;
      row.redirect_uris = JSON.parse(row.redirect_uris || "[]");
      row.grant_types = JSON.parse(row.grant_types || "[]");
      return row;
    },
    touchClient(clientId) {
      db.prepare("UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?").run(Date.now(), clientId);
    },
    addCode(c) {
      db.prepare(
        `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at, used, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(c.code_hash, c.client_id, c.redirect_uri, c.code_challenge,
        c.code_challenge_method, c.scope, c.resource, c.expires_at, c.created_at);
    },
    getCode(hash) {
      return db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(hash) || null;
    },
    consumeCode(hash, now) {
      const info = db.prepare(
        "UPDATE oauth_codes SET used = 1 WHERE code_hash = ? AND used = 0 AND expires_at > ?"
      ).run(hash, now);
      return Number(info.changes || 0) === 1;
    },
    addToken(t) {
      db.prepare(
        `INSERT INTO oauth_tokens (token_hash, client_id, kind, scope, resource, parent_hash, created_at, expires_at, revoked)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
      ).run(t.token_hash, t.client_id, t.kind, t.scope, t.resource,
        t.parent_hash || null, t.created_at, t.expires_at);
    },
    getToken(hash) {
      return db.prepare("SELECT * FROM oauth_tokens WHERE token_hash = ?").get(hash) || null;
    },
    consumeRefreshToken(hash, now) {
      const info = db.prepare(
        "UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ? AND kind = 'refresh' AND revoked = 0 AND expires_at > ?"
      ).run(hash, now);
      return Number(info.changes || 0) === 1;
    },
    countClients() {
      const row = db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get();
      return Number(row.n || 0);
    },
    revokeToken(hash) {
      db.prepare("UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ?").run(hash);
    },
    purgeExpired(now) {
      db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now);
      db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ? AND revoked = 1").run(now);
    },
  };
}

function createMemoryStoreApi() {
  const mem = state.memory;
  return {
    kind: "memory",
    addClient(c) { mem.clients.set(c.client_id, Object.assign({ last_used_at: 0 }, c)); },
    getClient(id) { return mem.clients.get(id) || null; },
    touchClient(id) {
      const c = mem.clients.get(id);
      if (c) c.last_used_at = Date.now();
    },
    addCode(c) { mem.codes.set(c.code_hash, Object.assign({ used: 0 }, c)); },
    getCode(hash) { return mem.codes.get(hash) || null; },
    consumeCode(hash, now) {
      const c = mem.codes.get(hash);
      if (!c || c.used || c.expires_at <= now) return false;
      c.used = 1;
      return true;
    },
    addToken(t) { mem.tokens.set(t.token_hash, Object.assign({ revoked: 0 }, t)); },
    getToken(hash) { return mem.tokens.get(hash) || null; },
    consumeRefreshToken(hash, now) {
      const t = mem.tokens.get(hash);
      if (!t || t.kind !== "refresh" || t.revoked || t.expires_at <= now) return false;
      t.revoked = 1;
      return true;
    },
    countClients() { return mem.clients.size; },
    revokeToken(hash) {
      const t = mem.tokens.get(hash);
      if (t) t.revoked = 1;
    },
    purgeExpired(now) {
      for (const [k, c] of mem.codes) if (c.expires_at < now) mem.codes.delete(k);
      for (const [k, t] of mem.tokens) if (t.expires_at < now && t.revoked) mem.tokens.delete(k);
    },
  };
}

let store = null;

function configure(options) {
  const opts = options || {};
  if (typeof opts.log === "function") state.log = opts.log;
  if (typeof opts.issuer === "string") state.issuer = opts.issuer.replace(/\/$/, "");
  if (typeof opts.strict === "boolean") state.strict = opts.strict;
  if (opts.db && (!store || store.kind !== "sqlite")) {
    try {
      store = createSqlStore(opts.db);
      state.db = opts.db;
      state.log("INFO", "OAUTH_STORE_READY", { backend: "sqlite", issuer: state.issuer || "(request)" });
    } catch (e) {
      state.log("WARN", "OAUTH_STORE_SQLITE_FAIL", { error: e.message });
      store = null;
    }
  }
  if (!store) {
    // Degraded mode: tokens live only in this process. Never pretend otherwise.
    if (!state.memory) state.memory = createMemoryStore();
    store = createMemoryStoreApi();
    if (!state.memoryLogged) {
      state.memoryLogged = true;
      state.log("WARN", "OAUTH_STORE_MEMORY", {
        message: "sqlite unavailable — OAuth clients/codes/tokens are process memory only",
      });
    }
  }
  state.ready = true;
  return true;
}

// ---------------------------------------------------------------------------
// Client registration (RFC 7591)
// ---------------------------------------------------------------------------

function registerClient(res, req, params) {
  if (rateLimited(req, "register", 10, 60 * 1000)) {
    json(res, 429, { error: "too_many_requests" }, { "Retry-After": "60" });
    return;
  }
  // Bound the registration table so an open DCR endpoint cannot fill the disk.
  if (store.countClients() >= 2000) {
    json(res, 503, { error: "temporarily_unavailable", error_description: "client registration limit reached" });
    return;
  }
  const uris = params.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0) {
    json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris is required" });
    return;
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    json(res, 400, { error: "invalid_redirect_uri", error_description: "too many redirect_uris" });
    return;
  }
  for (const uri of uris) {
    if (!validRedirectUri(uri)) {
      json(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be https, or http on a loopback host, without a fragment",
      });
      return;
    }
  }

  const method = String(params.token_endpoint_auth_method || "none");
  const allowedMethods = ["none", "client_secret_post", "client_secret_basic"];
  if (!allowedMethods.includes(method)) {
    json(res, 400, { error: "invalid_client_metadata", error_description: "unsupported token_endpoint_auth_method" });
    return;
  }
  const responseTypes = params.response_types || ["code"];
  if (!Array.isArray(responseTypes) || responseTypes.some((t) => t !== "code")) {
    json(res, 400, { error: "invalid_client_metadata", error_description: "only response_type=code is supported" });
    return;
  }

  const clientId = "mcpc_" + randomToken(18);
  const secret = method === "none" ? "" : randomToken(32);
  const now = Date.now();
  store.addClient({
    client_id: clientId,
    client_secret_hash: secret ? sha256(secret) : null,
    client_name: String(params.client_name || "MCP client").slice(0, 120),
    redirect_uris: uris,
    auth_method: method,
    grant_types: ["authorization_code", "refresh_token"],
    created_at: now,
  });

  state.log("INFO", "OAUTH_CLIENT_REGISTERED", {
    client_id: clientId,
    name: String(params.client_name || "").slice(0, 60),
    auth_method: method,
    redirects: uris.length,
  });

  const body = {
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: String(params.client_name || "MCP client").slice(0, 120),
    redirect_uris: uris,
    token_endpoint_auth_method: method,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope: DEFAULT_SCOPE,
  };
  if (secret) {
    body.client_secret = secret;
    body.client_secret_expires_at = 0;
  }
  json(res, 201, body);
}

// ---------------------------------------------------------------------------
// Authorization endpoint
// ---------------------------------------------------------------------------

function authorizeErrorRedirect(res, redirectUri, stateValue, error, description) {
  const target = new URL(redirectUri);
  target.searchParams.set("error", error);
  if (description) target.searchParams.set("error_description", description);
  if (stateValue) target.searchParams.set("state", stateValue);
  res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
  res.end();
}

function renderConsent(res, req, pending) {
  const client = store.getClient(pending.client_id);
  const needsAdmin = !!process.env.ADMIN_TOKEN;
  const adminField = needsAdmin
    ? '<label for="admin_token">Admin token</label><input id="admin_token" name="admin_token" type="password" autocomplete="off" required>'
    : "";
  html(res, 200, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize MCP client</title>
<style>
:root{color-scheme:light dark}
body{font-family:system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.5}
code{background:rgba(127,127,127,.15);padding:.1rem .3rem;border-radius:.25rem;word-break:break-all}
label{display:block;margin-top:1rem;font-weight:600}
input{width:100%;padding:.5rem;margin-top:.25rem;box-sizing:border-box}
button{margin-top:1.25rem;padding:.6rem 1.4rem;font-size:1rem;cursor:pointer}
.muted{opacity:.7;font-size:.9rem}
</style></head><body>
<h1>Authorize ${escapeHtml(client ? client.client_name : "MCP client")}</h1>
<p><code>${escapeHtml(pending.client_id)}</code> wants to call tools on <code>${escapeHtml(pending.resource)}</code>.</p>
<p class="muted">Requested scope: <code>${escapeHtml(pending.scope)}</code><br>
Redirect: <code>${escapeHtml(pending.redirect_uri)}</code></p>
<form method="post" action="/authorize">
<input type="hidden" name="consent_id" value="${escapeHtml(pending.id)}">
<input type="hidden" name="csrf" value="${escapeHtml(pending.csrf)}">
<input type="hidden" name="decision" value="approve">
${adminField}
<button type="submit">Approve</button>
</form>
<form method="post" action="/authorize">
<input type="hidden" name="consent_id" value="${escapeHtml(pending.id)}">
<input type="hidden" name="csrf" value="${escapeHtml(pending.csrf)}">
<input type="hidden" name="decision" value="deny">
<button type="submit">Deny</button>
</form>
<p class="muted">Only approve clients you started yourself. The code expires in 60 seconds.</p>
</body></html>`);
}

function handleAuthorizeGet(res, req, query) {
  const responseType = query.get("response_type") || "";
  const clientId = query.get("client_id") || "";
  const redirectUri = query.get("redirect_uri") || "";
  const stateValue = query.get("state") || "";
  const codeChallenge = query.get("code_challenge") || "";
  const challengeMethod = query.get("code_challenge_method") || "";
  const scope = grantScope(query.get("scope"));
  const resource = query.get("resource") || "";

  const client = clientId ? store.getClient(clientId) : null;
  if (!client) {
    state.log("WARN", "OAUTH_AUTHORIZE_DENIED", { reason: "unknown_client" });
    html(res, 400, "<h1>Unknown client</h1><p>Register the client first via POST /register.</p>");
    return;
  }
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    state.log("WARN", "OAUTH_AUTHORIZE_DENIED", { reason: "redirect_uri_mismatch", client_id: clientId });
    html(res, 400, "<h1>redirect_uri mismatch</h1><p>The redirect URI is not registered for this client.</p>");
    return;
  }
  if (responseType !== "code") {
    authorizeErrorRedirect(res, redirectUri, stateValue, "unsupported_response_type", "only code is supported");
    return;
  }
  if (!codeChallenge || challengeMethod !== "S256" || codeChallenge.length < 43) {
    // PKCE downgrade attempts get an explicit error, never a code.
    authorizeErrorRedirect(res, redirectUri, stateValue, "invalid_request", "PKCE with code_challenge_method=S256 is required");
    return;
  }
  if (resource && resource !== resourceFor(req)) {
    authorizeErrorRedirect(res, redirectUri, stateValue, "invalid_target", "resource does not match this server");
    return;
  }

  const now = Date.now();
  for (const [id, p] of state.pending) if (p.expires_at < now) state.pending.delete(id);
  if (state.pending.size > 500) {
    const oldest = state.pending.keys().next().value;
    state.pending.delete(oldest);
  }

  const pending = {
    id: randomToken(16),
    csrf: randomToken(24),
    client_id: clientId,
    redirect_uri: redirectUri,
    state: stateValue,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    scope,
    resource: resource || resourceFor(req),
    expires_at: now + CONSENT_TTL_MS,
  };
  state.pending.set(pending.id, pending);
  renderConsent(res, req, pending);
}

async function handleAuthorizePost(res, req) {
  const params = await parseParams(req);
  const pending = state.pending.get(params.consent_id || "");
  const remote = req.socket && req.socket.remoteAddress;
  if (!pending || pending.expires_at < Date.now()) {
    html(res, 400, "<h1>Consent expired</h1><p>Start the authorization again.</p>");
    return;
  }
  if (!safeEqual(pending.csrf, params.csrf || "")) {
    state.log("WARN", "OAUTH_CONSENT_DENIED", { reason: "csrf", client_id: pending.client_id });
    html(res, 400, "<h1>Invalid consent token</h1>");
    return;
  }
  if (params.decision !== "approve") {
    state.pending.delete(pending.id);
    state.log("INFO", "OAUTH_CONSENT_DENIED", { reason: "user_denied", client_id: pending.client_id });
    authorizeErrorRedirect(res, pending.redirect_uri, pending.state, "access_denied", "the user denied the request");
    return;
  }
  if (process.env.ADMIN_TOKEN) {
    if (!safeEqual(process.env.ADMIN_TOKEN, params.admin_token || "")) {
      state.log("WARN", "OAUTH_CONSENT_DENIED", { reason: "admin_token", client_id: pending.client_id });
      html(res, 403, "<h1>Admin token required</h1><p>The approval token was missing or wrong.</p>");
      return;
    }
  } else if (!isLoopbackAddress(remote) && process.env.OAUTH_ALLOW_REMOTE_CONSENT !== "1") {
    // No admin token configured: never let a remote caller approve itself.
    state.log("WARN", "OAUTH_CONSENT_DENIED", { reason: "remote_consent", client_id: pending.client_id });
    html(res, 403, "<h1>Remote consent disabled</h1><p>Set ADMIN_TOKEN, or approve from loopback.</p>");
    return;
  }

  state.pending.delete(pending.id);
  const code = randomToken(32);
  const now = Date.now();
  store.addCode({
    code_hash: sha256(code),
    client_id: pending.client_id,
    redirect_uri: pending.redirect_uri,
    code_challenge: pending.code_challenge,
    code_challenge_method: "S256",
    scope: pending.scope,
    resource: pending.resource,
    expires_at: now + CODE_TTL_MS,
    created_at: now,
  });
  store.touchClient(pending.client_id);
  state.log("INFO", "OAUTH_CODE_ISSUED", { client_id: pending.client_id, scope: pending.scope });

  const target = new URL(pending.redirect_uri);
  target.searchParams.set("code", code);
  if (pending.state) target.searchParams.set("state", pending.state);
  res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
  res.end();
}

// ---------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------

function tokenError(res, status, error, description, headers) {
  json(res, status, {
    error,
    error_description: description || undefined,
  }, headers);
  state.log("WARN", "OAUTH_TOKEN_DENIED", { reason: error });
}

function clientAuth(req, params) {
  let clientId = params.client_id || "";
  let secret = params.client_secret || "";
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("basic ")) {
    try {
      const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
      const idx = decoded.indexOf(":");
      if (idx >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, idx));
        secret = decodeURIComponent(decoded.slice(idx + 1));
      }
    } catch (_) { /* fall through to body credentials */ }
  }
  if (!clientId) return null;
  const client = store.getClient(clientId);
  if (!client) return null;
  if (client.auth_method === "none") {
    if (secret) return null; // public client must not present a secret
    return client;
  }
  const presented = sha256(secret);
  if (!client.client_secret_hash || !safeEqual(client.client_secret_hash, presented)) return null;
  return client;
}

function issueTokens(res, client, scope, resource, parentHash) {
  const now = Date.now();
  const access = randomToken(32);
  const refresh = randomToken(32);
  store.addToken({
    token_hash: sha256(access), client_id: client.client_id, kind: "access",
    scope, resource, parent_hash: parentHash || null,
    created_at: now, expires_at: now + ACCESS_TTL_MS,
  });
  store.addToken({
    token_hash: sha256(refresh), client_id: client.client_id, kind: "refresh",
    scope, resource, parent_hash: null,
    created_at: now, expires_at: now + REFRESH_TTL_MS,
  });
  state.log("INFO", "OAUTH_TOKEN_ISSUED", {
    client_id: client.client_id, kind: "access+refresh", scope, rotated: !!parentHash,
  });
  json(res, 200, {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.floor(ACCESS_TTL_MS / 1000),
    refresh_token: refresh,
    scope,
    resource,
  });
}

async function handleToken(res, req) {
  if (rateLimited(req, "token", 60, 60 * 1000)) {
    tokenError(res, 429, "too_many_requests", "retry later", { "Retry-After": "60" });
    return;
  }
  const params = await parseParams(req);
  const grantType = params.grant_type || "";
  const client = clientAuth(req, params);
  if (!client) {
    tokenError(res, 401, "invalid_client", "client authentication failed", { "WWW-Authenticate": 'Basic realm="oauth"' });
    return;
  }

  if (grantType === "authorization_code") {
    const code = params.code || "";
    const redirectUri = params.redirect_uri || "";
    const verifier = params.code_verifier || "";
    if (!code || !redirectUri || !verifier) {
      tokenError(res, 400, "invalid_request", "code, redirect_uri and code_verifier are required");
      return;
    }
    if (verifier.length < 43 || verifier.length > 128) {
      tokenError(res, 400, "invalid_request", "code_verifier must be 43-128 characters");
      return;
    }
    const row = store.getCode(sha256(code));
    if (!row || row.client_id !== client.client_id || row.redirect_uri !== redirectUri) {
      tokenError(res, 400, "invalid_grant", "code is not valid for this client");
      return;
    }
    if (row.expires_at < Date.now()) {
      tokenError(res, 400, "invalid_grant", "code expired");
      return;
    }
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    if (!safeEqual(row.code_challenge, challenge)) {
      tokenError(res, 400, "invalid_grant", "PKCE verification failed");
      return;
    }
    if (!store.consumeCode(row.code_hash, Date.now())) {
      tokenError(res, 400, "invalid_grant", "code already used");
      return;
    }
    issueTokens(res, client, row.scope || DEFAULT_SCOPE, row.resource || resourceFor(req), null);
    return;
  }

  if (grantType === "refresh_token") {
    const refresh = params.refresh_token || "";
    if (!refresh) {
      tokenError(res, 400, "invalid_request", "refresh_token is required");
      return;
    }
    const row = store.getToken(sha256(refresh));
    if (!row || row.kind !== "refresh" || row.revoked || row.expires_at < Date.now()) {
      tokenError(res, 400, "invalid_grant", "refresh token is not valid");
      return;
    }
    if (row.client_id !== client.client_id) {
      tokenError(res, 400, "invalid_grant", "refresh token belongs to another client");
      return;
    }
    // Atomic rotation: exactly one concurrent request may consume the token.
    if (!store.consumeRefreshToken(row.token_hash, Date.now())) {
      tokenError(res, 400, "invalid_grant", "refresh token already used");
      return;
    }
    issueTokens(res, client, row.scope || DEFAULT_SCOPE, row.resource || resourceFor(req), row.token_hash);
    return;
  }

  tokenError(res, 400, "unsupported_grant_type", "only authorization_code and refresh_token are supported");
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

function metadata(req) {
  const issuer = issuerFor(req);
  return {
    issuer,
    authorization_endpoint: issuer + "/authorize",
    token_endpoint: issuer + "/token",
    registration_endpoint: issuer + "/register",
    revocation_endpoint: issuer + "/revoke",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [DEFAULT_SCOPE, "tools"],
    service_documentation: "https://modelcontextprotocol.io/specification/draft/basic/authorization",
  };
}

function protectedResource(req) {
  const issuer = issuerFor(req);
  return {
    resource: resourceFor(req),
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [DEFAULT_SCOPE, "tools"],
    resource_documentation: "https://modelcontextprotocol.io/specification/draft/basic/authorization",
  };
}

/**
 * Handle an OAuth request. Returns true when the request was consumed.
 * Safe to call before the static file handler.
 */
async function handle(req, res, url, method) {
  if (!state.ready) configure({});
  const pathname = url || (req.url || "").split("?")[0];

  // Discovery documents (also served on the /mcp path suffix).
  if (method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
       pathname === "/.well-known/oauth-protected-resource/mcp")) {
    json(res, 200, protectedResource(req), { "Access-Control-Allow-Origin": "*" });
    return true;
  }
  if (method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" ||
       pathname === "/.well-known/oauth-authorization-server/mcp")) {
    json(res, 200, metadata(req), { "Access-Control-Allow-Origin": "*" });
    return true;
  }

  if (pathname === "/register" && method === "POST") {
    const params = await parseParams(req);
    registerClient(res, req, params);
    return true;
  }
  if (pathname === "/register" && method === "GET") {
    json(res, 200, { status: "ok", message: "POST /register with redirect_uris to register a client" });
    return true;
  }
  if (pathname === "/authorize" && method === "GET") {
    handleAuthorizeGet(res, req, new URL(req.url, "http://local").searchParams);
    return true;
  }
  if (pathname === "/authorize" && method === "POST") {
    await handleAuthorizePost(res, req);
    return true;
  }
  if (pathname === "/token" && method === "POST") {
    await handleToken(res, req);
    return true;
  }
  if (pathname === "/revoke" && method === "POST") {
    const params = await parseParams(req);
    const raw = params.token || "";
    if (raw) store.revokeToken(sha256(raw));
    json(res, 200, {});
    return true;
  }
  return false;
}

/**
 * Validate an access token from the Authorization header.
 * Audience is bound to this server's /mcp resource.
 */
function verifyBearer(req) {
  const header = String(req.headers.authorization || "");
  if (!header.toLowerCase().startsWith("bearer ")) return { ok: false, reason: "no_bearer" };
  const raw = header.slice(7).trim();
  if (!raw) return { ok: false, reason: "empty_bearer" };
  if (!store) return { ok: false, reason: "store_not_ready" };
  const row = store.getToken(sha256(raw));
  if (!row || row.kind !== "access") return { ok: false, reason: "invalid_token" };
  if (row.revoked) return { ok: false, reason: "revoked" };
  if (row.expires_at < Date.now()) return { ok: false, reason: "expired" };
  const expected = state.issuer ? state.issuer + "/mcp" : resourceFor(req);
  if (row.resource && row.resource !== expected) {
    return { ok: false, reason: "wrong_audience" };
  }
  return { ok: true, client_id: row.client_id, scope: row.scope, resource: row.resource };
}

function challenge(res, req) {
  const meta = issuerFor(req) + "/.well-known/oauth-protected-resource/mcp";
  json(res, 401, {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32001, message: "Unauthorized: Bearer token required" },
  }, {
    "WWW-Authenticate": 'Bearer resource_metadata="' + meta + '", scope="' + DEFAULT_SCOPE + '"',
    "Access-Control-Expose-Headers": "WWW-Authenticate",
  });
  state.log("WARN", "MCP_OAUTH_CHALLENGE", {
    remote: req.socket ? req.socket.remoteAddress : "",
    resource_metadata: meta,
  });
}

function isStrict() {
  return state.strict === true;
}

module.exports = {
  configure,
  handle,
  verifyBearer,
  challenge,
  isStrict,
  // exported for focused tests and diagnostics
  validRedirectUri,
  metadata,
  protectedResource,
  sha256,
};
