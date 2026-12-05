#!/usr/bin/env node
// script/oauth-e2e.mjs — real-path proof for the OAuth 2.1 module.
//
// Runs the BUILT artifact (build/api.js), never the origin tree, on a scratch
// port and a scratch DATA_DIR. Covers discovery, DCR, PKCE, consent, code
// exchange, reuse rejection, refresh rotation, revoke, strict /mcp challenge
// and hash-at-rest storage.
//
// Usage:
//   node script/oauth-e2e.mjs               full suite, prints OAUTH_E2E_OK
//   node script/oauth-e2e.mjs --only=mcp    strict /mcp slice, MCP_STRICT_OK
//   node script/oauth-e2e.mjs --only=hash   storage slice, TOKENS_HASHED_OK
//   node script/oauth-e2e.mjs --only=refresh refresh slice, REFRESH_ROTATE_OK

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? onlyArg.split("=")[1] : "";
const ADMIN_TOKEN = "oauth-e2e-admin-token";

const children = [];
const results = [];
let failures = 0;

function log(line) {
  process.stdout.write(line + "\n");
}

function ok(name) {
  results.push(name);
  log("  ok " + name);
}

function bad(name, detail) {
  failures += 1;
  log("  FAIL " + name + (detail ? " — " + detail : ""));
}

function assert(cond, name, detail) {
  if (cond) ok(name);
  else bad(name, detail);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256b64url(value) {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

async function http(url, options = {}) {
  const res = await fetch(url, { redirect: "manual", ...options });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

function form(obj) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(obj).toString(),
  };
}

function pick(html, name) {
  const re = new RegExp('name="' + name + '" value="([^"]+)"');
  const m = html.match(re);
  return m ? m[1] : "";
}

async function waitReady(base, ms) {
  const until = Date.now() + (ms || 20000);
  while (Date.now() < until) {
    try {
      const r = await http(base + "/api/version");
      if (r.status === 200) return true;
    } catch (_) { /* not up yet */ }
    await sleep(200);
  }
  return false;
}

function startServer(port, dataDir, strict) {
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    BIND_ADDR: "127.0.0.1",
    APP_URL: "http://127.0.0.1:" + port,
    OAUTH_ISSUER: "",
    DATA_DIR: dataDir,
    LOG_DIR: path.join(dataDir, "logs"),
    UDS_PATH: path.join(dataDir, "mcp.sock"),
    ADMIN_TOKEN,
    OAUTH_REQUIRE_TOKEN: strict ? "1" : "0",
    WATCHDOG_INTERVAL: "600000",
    NODE_ENV: "test",
  });
  const child = spawn(process.execPath, ["build/api.js"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tail = { out: "", err: "" };
  child.stdout.on("data", (d) => { tail.out = (tail.out + d.toString()).slice(-4000); });
  child.stderr.on("data", (d) => { tail.err = (tail.err + d.toString()).slice(-4000); });
  child.on("exit", () => { /* handled by stopServer */ });
  children.push({ child, tail, port });
  return { child, tail };
}

async function stopServer(entry) {
  if (!entry) return;
  const child = entry.child;
  if (child.exitCode === null) {
    child.kill("SIGTERM");
    const until = Date.now() + 4000;
    while (child.exitCode === null && Date.now() < until) await sleep(100);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

async function stopAll() {
  for (const entry of children) await stopServer(entry);
}

function freshDataDir(name) {
  const dir = path.join(ROOT, ".zombiecoder", "oauth-e2e", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// OAuth flow helpers
// ---------------------------------------------------------------------------

async function registerClient(base, redirectUri, extra) {
  const body = Object.assign({
    redirect_uris: [redirectUri],
    client_name: "oauth-e2e-client",
    token_endpoint_auth_method: "none",
    response_types: ["code"],
    grant_types: ["authorization_code", "refresh_token"],
  }, extra || {});
  return http(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function beginConsent(base, client, redirectUri, scope) {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = sha256b64url(verifier);
  const qs = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirectUri,
    state: "state-" + crypto.randomBytes(4).toString("hex"),
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: scope || "mcp",
    resource: base + "/mcp",
  });
  const page = await http(base + "/authorize?" + qs.toString());
  return {
    verifier,
    challenge,
    page,
    consentId: pick(page.text, "consent_id"),
    csrf: pick(page.text, "csrf"),
  };
}

async function approve(base, flow, adminToken) {
  return http(base + "/authorize", form({
    consent_id: flow.consentId,
    csrf: flow.csrf,
    decision: "approve",
    admin_token: adminToken || "",
  }));
}

function codeFromLocation(location) {
  try {
    return new URL(location).searchParams.get("code") || "";
  } catch (_) {
    return "";
  }
}

async function exchangeCode(base, client, redirectUri, code, verifier) {
  return http(base + "/token", form({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: client.client_id,
    code_verifier: verifier,
  }));
}

async function refreshToken(base, client, token) {
  return http(base + "/token", form({
    grant_type: "refresh_token",
    refresh_token: token,
    client_id: client.client_id,
  }));
}

async function mcpInitialize(base, token) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  return http(base + "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "oauth-e2e", version: "1.0.0" },
      },
    }),
  });
}

async function fullAuthorizedFlow(base, redirectUri) {
  const reg = await registerClient(base, redirectUri);
  if (reg.status !== 201) throw new Error("register failed " + reg.status + " " + reg.text.slice(0, 200));
  const client = JSON.parse(reg.text);
  const scope = await beginConsent(base, client, redirectUri);
  if (scope.page.status !== 200) throw new Error("consent page failed " + scope.page.status);
  const approved = await approve(base, scope, ADMIN_TOKEN);
  const code = codeFromLocation(approved.headers.get("location") || "");
  if (!code) throw new Error("no code in redirect: " + approved.status + " " + (approved.headers.get("location") || ""));
  const tok = await exchangeCode(base, client, redirectUri, code, scope.verifier);
  if (tok.status !== 200) throw new Error("token failed " + tok.status + " " + tok.text.slice(0, 200));
  return { client, flow: scope, code, tokens: JSON.parse(tok.text) };
}

// ---------------------------------------------------------------------------
// Suites
// ---------------------------------------------------------------------------

async function suiteDiscoveryAndDcr(base) {
  const meta = await http(base + "/.well-known/oauth-authorization-server");
  let m = {};
  try { m = JSON.parse(meta.text); } catch (_) { /* asserted below */ }
  assert(meta.status === 200 && !!m.authorization_endpoint && !!m.token_endpoint &&
    !!m.registration_endpoint && Array.isArray(m.code_challenge_methods_supported) &&
    m.code_challenge_methods_supported.includes("S256"), "META_OK");

  const pr = await http(base + "/.well-known/oauth-protected-resource/mcp");
  let p = {};
  try { p = JSON.parse(pr.text); } catch (_) { /* asserted below */ }
  assert(pr.status === 200 && p.resource === base + "/mcp" &&
    Array.isArray(p.authorization_servers) && p.authorization_servers[0] === base,
    "RESOURCE_META_OK", pr.text.slice(0, 160));

  const reject = await registerClient(base, "http://evil.example/callback");
  assert(reject.status === 400 &&
    String(JSON.parse(reject.text).error || "").includes("redirect"),
    "DCR_REJECT_OK", reject.text.slice(0, 160));

  const reg = await registerClient(base, "http://127.0.0.1:45999/callback");
  let c = {};
  try { c = JSON.parse(reg.text); } catch (_) { /* asserted below */ }
  assert(reg.status === 201 && !!c.client_id && !c.client_secret,
    "DCR_OK", reg.text.slice(0, 160));

  const client = c;
  const redirectUri = "http://127.0.0.1:45999/callback";

  // PKCE downgrade must be refused before any code is issued.
  const noPkceQs = new URLSearchParams({
    response_type: "code", client_id: client.client_id,
    redirect_uri: redirectUri, state: "nopkce",
  });
  const noPkce = await http(base + "/authorize?" + noPkceQs.toString());
  const loc = noPkce.headers.get("location") || "";
  assert(noPkce.status === 302 && loc.includes("error=invalid_request"), "PKCE_REQUIRED_OK",
    noPkce.status + " " + loc.slice(0, 160));

  // Consent form + admin-token guard.
  const flow = await beginConsent(base, client, redirectUri);
  assert(flow.page.status === 200 && !!flow.consentId && !!flow.csrf, "CONSENT_FORM_OK");

  const wrongAdmin = await approve(base, flow, "wrong-token");
  assert(wrongAdmin.status === 403, "ADMIN_GUARD_OK", String(wrongAdmin.status));

  const approved = await approve(base, flow, ADMIN_TOKEN);
  const code = codeFromLocation(approved.headers.get("location") || "");
  assert(approved.status === 302 && !!code, "CODE_ISSUED_OK");

  const tok = await exchangeCode(base, client, redirectUri, code, flow.verifier);
  let t = {};
  try { t = JSON.parse(tok.text); } catch (_) { /* asserted below */ }
  assert(tok.status === 200 && !!t.access_token && t.token_type === "Bearer" && !!t.refresh_token,
    "TOKEN_ISSUED_OK", tok.text.slice(0, 200));

  // Same code again must fail.
  const reuse = await exchangeCode(base, client, redirectUri, code, flow.verifier);
  assert(reuse.status === 400 && JSON.parse(reuse.text).error === "invalid_grant",
    "CODE_ONCE_OK", reuse.text.slice(0, 160));

  // Wrong verifier on a fresh code must fail.
  const flow2 = await beginConsent(base, client, redirectUri);
  const approved2 = await approve(base, flow2, ADMIN_TOKEN);
  const code2 = codeFromLocation(approved2.headers.get("location") || "");
  const wrongVerifier = await exchangeCode(base, client, redirectUri, code2, sha256b64url("wrong"));
  assert(wrongVerifier.status === 400 && JSON.parse(wrongVerifier.text).error === "invalid_grant",
    "VERIFIER_ENFORCED_OK", wrongVerifier.text.slice(0, 160));

  return { client, redirectUri, tokens: t, verifier: flow2.verifier, code2 };
}

async function suiteRefresh(base, ctx) {
  const r = await refreshToken(base, ctx.client, ctx.tokens.refresh_token);
  let body = {};
  try { body = JSON.parse(r.text); } catch (_) { /* asserted below */ }
  assert(r.status === 200 && !!body.access_token && body.access_token !== ctx.tokens.access_token,
    "REFRESH_OK", r.text.slice(0, 160));

  const replay = await refreshToken(base, ctx.client, ctx.tokens.refresh_token);
  assert(replay.status === 400 && JSON.parse(replay.text).error === "invalid_grant",
    "REFRESH_ROTATE_OK", replay.text.slice(0, 160));

  const revoked = await http(base + "/revoke", form({ token: body.access_token, client_id: ctx.client.client_id }));
  assert(revoked.status === 200, "REVOKE_OK");
  return body;
}

async function suiteHashAtRest(dataDir, tokens) {
  const dbPath = path.join(dataDir, "models.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT token_hash, kind FROM oauth_tokens").all();
  db.close();
  const bytes = fs.readFileSync(dbPath);
  const rawAccess = Buffer.from(tokens.access_token, "utf8");
  const rawRefresh = Buffer.from(tokens.refresh_token, "utf8");
  const leak = bytes.includes(rawAccess) || bytes.includes(rawRefresh);
  const expected = crypto.createHash("sha256").update(tokens.access_token).digest("hex");
  const stored = rows.some((r) => r.token_hash === expected && r.kind === "access");
  assert(rows.length >= 2 && !leak && stored, "TOKENS_HASHED_OK",
    "rows=" + rows.length + " leak=" + leak + " stored=" + stored);
}

async function suiteStrictMcp(base) {
  const noAuth = await mcpInitialize(base, "");
  const challenge = noAuth.headers.get("www-authenticate") || "";
  assert(noAuth.status === 401 && challenge.includes("resource_metadata="),
    "MCP_401_CHALLENGE_OK", noAuth.status + " " + challenge);

  const ctx = await fullAuthorizedFlow(base, "http://127.0.0.1:45998/callback");
  const withToken = await mcpInitialize(base, ctx.tokens.access_token);
  let body = {};
  try { body = JSON.parse(withToken.text); } catch (_) { /* asserted below */ }
  assert(withToken.status === 200 && body.result && body.result.protocolVersion,
    "MCP_TOKEN_OK", withToken.text.slice(0, 200));

  await http(base + "/revoke", form({ token: ctx.tokens.access_token }));
  const afterRevoke = await mcpInitialize(base, ctx.tokens.access_token);
  assert(afterRevoke.status === 401, "MCP_REVOKE_ENFORCED_OK", String(afterRevoke.status));

  return ctx;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const portA = 3900 + (process.pid % 80);
const portB = portA + 1;
const baseA = "http://127.0.0.1:" + portA;
const baseB = "http://127.0.0.1:" + portB;
const dirA = freshDataDir("a");
const dirB = freshDataDir("b");

try {
  log("[oauth-e2e] building the artifact");
  execFileSync(process.execPath, [path.join("script", "build.mjs")], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (!fs.existsSync(path.join(ROOT, "build", "oauth-server.js"))) {
    throw new Error("build/oauth-server.js missing");
  }
  log("[oauth-e2e] build/oauth-server.js present");

  if (ONLY !== "mcp") {
    startServer(portA, dirA, false);
    if (!(await waitReady(baseA))) throw new Error("server A did not start on " + portA);
    log("[oauth-e2e] server A (non-strict) ready on " + portA);

    const ctx = await suiteDiscoveryAndDcr(baseA);

    // Legacy loopback path must keep working when strict mode is off.
    const legacy = await mcpInitialize(baseA, "");
    assert(legacy.status === 200, "LEGACY_LOOPBACK_OK", String(legacy.status));

    const bearer = await mcpInitialize(baseA, ctx.tokens.access_token);
    assert(bearer.status === 200, "MCP_BEARER_OK", String(bearer.status));

    if (ONLY === "hash") {
      await suiteHashAtRest(dirA, ctx.tokens);
    } else if (ONLY === "refresh") {
      await suiteRefresh(baseA, ctx);
    } else {
      await suiteRefresh(baseA, ctx);
      await suiteHashAtRest(dirA, ctx.tokens);
    }
    await stopServer(children[children.length - 1]);
  }

  if (!ONLY || ONLY === "mcp") {
    startServer(portB, dirB, true);
    if (!(await waitReady(baseB))) throw new Error("server B did not start on " + portB);
    log("[oauth-e2e] server B (strict) ready on " + portB);
    await suiteStrictMcp(baseB);
    await stopServer(children[children.length - 1]);
  }
} catch (e) {
  bad("EXCEPTION", e && e.message ? e.message : String(e));
} finally {
  await stopAll();
}

if (failures > 0) {
  log("OAUTH_E2E_FAIL failures=" + failures + " passed=" + results.length);
  process.exit(1);
}

if (ONLY === "mcp") {
  log("MCP_STRICT_OK challenge=1 token=1 revoke=1");
} else if (ONLY === "hash") {
  log("TOKENS_HASHED_OK");
} else if (ONLY === "refresh") {
  log("REFRESH_ROTATE_OK");
} else {
  log("OAUTH_E2E_OK meta=2 dcr=2 pkce=1 code=1 verifier=1 refresh=1 revoke=1 mcp_strict=1 legacy=1 hashed=1");
}
process.exit(0);
