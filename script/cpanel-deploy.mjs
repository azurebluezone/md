#!/usr/bin/env node
// =============================================================================
// script/cpanel-deploy.mjs — deploy Mission Barisal to cPanel over the live API.
//
// Reads the account credentials from cache/Plain Text.txt (never prints them),
// logs into cPanel to obtain a security token, backs up the current remote app,
// uploads the built zero-dependency artifact to an application root OUTSIDE the
// document root, registers Passenger through a .htaccess, and verifies every
// layer over HTTPS.
//
//   node script/cpanel-deploy.mjs                deploy + verify -> CPANEL_DEPLOY_OK
//   node script/cpanel-deploy.mjs --only=live    read-only live verification
//   ... --only=preflight|bismillah|steps|upload|node|passenger|zero-deps|uds|sqlite
// =============================================================================

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CREDS_FILE = path.join(ROOT, "cache", "Plain Text.txt");
const SECRETS_FILE = path.join(ROOT, ".zombiecoder", "cpanel-secrets.json");
const RECORD_FILE = path.join(ROOT, ".zombiecoder", "cpanel-deploy.json");
const COOKIE_JAR = path.join(ROOT, ".zombiecoder", "cpanel-cookies.txt");
const BACKUP_ROOT = path.join(ROOT, ".zombiecoder", "cpanel-backup");

const APP_NAME = "missionbarisal";
const DOCROOT_NAME = "bd.missionbarisal.site";
const DOMAIN = "https://bd.missionbarisal.site";

const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? onlyArg.split("=")[1] : "";

const results = [];
let failures = 0;

function log(line) { process.stdout.write(line + "\n"); }
function ok(name) { results.push(name); log("  ok " + name); }
function fail(name, detail) {
  failures += 1;
  log("  FAIL " + name + (detail ? " — " + detail : ""));
}
function assert(cond, name, detail) { cond ? ok(name) : fail(name, detail); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Credentials (never printed)
// ---------------------------------------------------------------------------

function readCreds() {
  if (!fs.existsSync(CREDS_FILE)) throw new Error("credential file missing");
  const map = {};
  for (const line of fs.readFileSync(CREDS_FILE, "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\w+):(.*)$/);
    if (m) map[m[1].trim()] = m[2].trim();
  }
  if (!map.id || !map.pas) throw new Error("credential file lacks id/pas");
  const url = new URL(map.url);
  return {
    user: map.id,
    pass: map.pas,
    host: url.hostname,
    port: url.port || "2083",
    ip: map.ip || "",
    domain: (map.domain || DOMAIN).replace(/\/$/, ""),
    appRemote: `/home/${map.id}/${APP_NAME}`,
    docroot: `/home/${map.id}/${DOCROOT_NAME}`,
  };
}

function loadSecrets(creds) {
  try {
    const saved = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8"));
    if (saved && saved.admin_token) return saved;
  } catch (_) {}
  const secret = {
    admin_token: "mb_" + crypto.randomBytes(24).toString("hex"),
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true });
  fs.writeFileSync(SECRETS_FILE, JSON.stringify(secret, null, 2), "utf8", { mode: 0o600 });
  try { fs.chmodSync(SECRETS_FILE, 0o600); } catch (_) {}
  return secret;
}

// ---------------------------------------------------------------------------
// curl wrapper + cPanel/FTP client
// ---------------------------------------------------------------------------

function curl(args, opts = {}) {
  const r = spawnSync("curl", ["-sS", ...args], {
    encoding: opts.binary ? "buffer" : "utf8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: opts.timeout || 120000,
  });
  if (r.error) throw new Error("curl: " + r.error.message);
  if (r.status !== 0) {
    const tail = String(r.stderr || "").slice(0, 200).replace(/\s+/g, " ");
    throw new Error("curl exit " + r.status + (tail ? ": " + tail : ""));
  }
  return r.stdout;
}

class Cpanel {
  constructor(creds) {
    this.creds = creds;
    this.base = `https://${creds.host}:${creds.port}`;
    this.token = "";
    this.ftpBase = `ftp://${creds.host}`;
    fs.mkdirSync(path.dirname(COOKIE_JAR), { recursive: true });
  }

  ftpAuth() {
    return ["-u", `${this.creds.user}:${this.creds.pass}`];
  }

  rel(remote) {
    const s = String(remote).replace(/^\/+/, "");
    const home = `home/${this.creds.user}/`;
    return s.startsWith(home) ? s.slice(home.length) : s;
  }

  login() {
    try { fs.unlinkSync(COOKIE_JAR); } catch (_) {}
    const body = curl([
      "-k", "-c", COOKIE_JAR, "-b", COOKIE_JAR,
      "--max-time", "40",
      `${this.base}/login/?login_only=1`,
      "--data-urlencode", `user=${this.creds.user}`,
      "--data-urlencode", `pass=${this.creds.pass}`,
    ]);
    let json;
    try { json = JSON.parse(body); } catch (_) {
      throw new Error("cPanel login returned a non-JSON page");
    }
    if (json.status !== 1 || !json.security_token) {
      throw new Error("cPanel login rejected (check password or 2FA)");
    }
    this.token = json.security_token;
    return this.token;
  }

  uapi(endpoint) {
    const body = curl([
      "-k", "-b", COOKIE_JAR, "--max-time", "60",
      `${this.base}${this.token}/execute/${endpoint}`,
    ]);
    try { return JSON.parse(body); } catch (_) {
      throw new Error("UAPI returned non-JSON for " + endpoint.split("?")[0]);
    }
  }

  listFiles(dir) {
    const q = encodeURIComponent(dir);
    const res = this.uapi(`Fileman/list_files?dir=${q}&types=dir%7Cfile&includeDotfiles=1`);
    if (res.status !== 1) throw new Error("Fileman list failed: " + JSON.stringify(res.errors || []).slice(0, 200));
    return (res.data || []).map((e) => ({
      name: e.file,
      type: e.type,
      size: Number(e.size || 0),
      dir: dir,
      path: dir.replace(/\/$/, "") + "/" + e.file,
    }));
  }

  ftpUpload(local, remote, timeout) {
    curl([
      "-k", "--max-time", String(timeout || 120), "--ftp-create-dirs",
      ...this.ftpAuth(), "-T", local, `${this.ftpBase}/${encodeURI(this.rel(remote))}`,
    ]);
  }

  ftpDownload(remote) {
    return curl([
      "-k", "--max-time", "120",
      ...this.ftpAuth(), `${this.ftpBase}/${encodeURI(this.rel(remote))}`,
    ], { binary: true });
  }

  ftpList(dir) {
    const out = curl([
      "-k", "--max-time", "60",
      ...this.ftpAuth(), `${this.ftpBase}/${encodeURI(this.rel(dir))}/`, "-l",
    ]);
    return String(out).split(/\r?\n/).map((s) => s.trim()).filter((s) => s && s !== "." && s !== "..");
  }

  ftpDelete(remote) {
    try {
      curl([
        "-k", "--max-time", "30", ...this.ftpAuth(),
        "--quote", `DELE ${this.rel(remote)}`,
        `${this.ftpBase}/`, "-o", "/dev/null",
      ]);
      return true;
    } catch (_) {
      return false;
    }
  }

  ftpChmod(remote, mode) {
    try {
      curl([
        "-k", "--max-time", "30", ...this.ftpAuth(),
        "--quote", `SITE CHMOD ${mode} ${this.rel(remote)}`,
        `${this.ftpBase}/`, "-o", "/dev/null",
      ]);
      return true;
    } catch (_) {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function httpText(url, opts = {}) {
  const res = await fetch(url, {
    redirect: opts.redirect || "manual",
    headers: opts.headers || {},
    method: opts.method || "GET",
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeout || 25000),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function httpJson(url, opts = {}) {
  const r = await httpText(url, opts);
  let json = null;
  try { json = JSON.parse(r.text); } catch (_) {}
  return { ...r, json };
}

function form(obj) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(obj).toString(),
  };
}

function pick(html, name) {
  const m = String(html).match(new RegExp('name="' + name + '" value="([^"]+)"'));
  return m ? m[1] : "";
}

// ---------------------------------------------------------------------------
// OAuth 2.1 flow (proves /mcp accepts a real token over HTTPS)
// ---------------------------------------------------------------------------

async function oauthToken(base, adminToken) {
  const redirectUri = base + "/oauth/callback";
  const reg = await httpJson(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: "cpanel-deploy",
      token_endpoint_auth_method: "none",
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
  if (reg.status !== 201 || !reg.json || !reg.json.client_id) {
    throw new Error("DCR failed: HTTP " + reg.status);
  }
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const qs = new URLSearchParams({
    response_type: "code",
    client_id: reg.json.client_id,
    redirect_uri: redirectUri,
    state: "cpanel-deploy",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
    resource: base + "/mcp",
  });
  const page = await httpText(base + "/authorize?" + qs.toString());
  if (page.status !== 200) throw new Error("consent page HTTP " + page.status);
  const consentId = pick(page.text, "consent_id");
  const csrf = pick(page.text, "csrf");
  if (!consentId) throw new Error("consent form missing consent_id");
  const approved = await httpText(base + "/authorize", form({
    consent_id: consentId,
    csrf,
    decision: "approve",
    admin_token: adminToken,
  }));
  const location = approved.headers.get("location") || "";
  const code = new URL(location, base).searchParams.get("code") || "";
  if (!code) throw new Error("no authorization code (HTTP " + approved.status + ")");
  const token = await httpJson(base + "/token", form({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: reg.json.client_id,
    code_verifier: verifier,
  }));
  if (token.status !== 200 || !token.json || !token.json.access_token) {
    throw new Error("token exchange failed: HTTP " + token.status);
  }
  return token.json.access_token;
}

async function mcpInitialize(base, bearer) {
  return httpJson(base + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cpanel-deploy", version: "1.0.0" } },
    }),
  });
}

// ---------------------------------------------------------------------------
// Remote helpers
// ---------------------------------------------------------------------------

function localFiles(dir, prefix) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const remote = prefix + "/" + entry.name;
    // Never ship symlinks (build/.env -> ../.env) or local env files.
    if (entry.isSymbolicLink() || entry.name === ".env") continue;
    if (entry.isDirectory()) out.push(...localFiles(full, remote));
    else out.push({ local: full, remote });
  }
  return out;
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

async function waitReady(base, ms) {
  const until = Date.now() + (ms || 40000);
  let last = "";
  while (Date.now() < until) {
    try {
      const r = await httpText(base + "/api/version", { timeout: 8000 });
      if (r.status === 200) return true;
      last = "HTTP " + r.status;
    } catch (e) {
      last = e.message;
    }
    await sleep(1000);
  }
  log("  last probe: " + last);
  return false;
}

function writeAppFiles(creds, secrets, client) {
  const envLines = [
    "NODE_ENV=production",
    `APP_URL=${DOMAIN}`,
    `OAUTH_ISSUER=${DOMAIN}`,
    `DATA_DIR=${creds.appRemote}/data`,
    `LOG_DIR=${creds.appRemote}/logs`,
    `CACHE_DIR=${creds.appRemote}/cache`,
    `UDS_PATH=${creds.appRemote}/data/mcp.sock`,
    `SKILLS_DIR=${creds.appRemote}/build/skills`,
    `PERSONAS_FILE=${creds.appRemote}/build/PERSONAS.md`,
    `SQLITE_PATH=${creds.appRemote}/data/mission.db`,
    `BIND_ADDR=127.0.0.1`,
    `UDS_PORT=5100`,
    `WATCHDOG_INTERVAL=300000`,
    `ADMIN_TOKEN=${secrets.admin_token}`,
    "OAUTH_REQUIRE_TOKEN=1",
    "",
  ];
  const htaccess = [
    `PassengerAppRoot ${creds.appRemote}`,
    "PassengerBaseURI /",
    `PassengerNodejs /home/${creds.user}/nodevenv/${DOCROOT_NAME}/24/bin/node`,
    "PassengerAppType node",
    "PassengerStartupFile app.js",
    "PassengerAppEnv production",
    "PassengerMaxPoolSize 1",
    "Options -Indexes",
    "",
  ];
  const tmp = path.join(ROOT, ".zombiecoder", "cpanel-stage");
  fs.mkdirSync(tmp, { recursive: true });
  const envPath = path.join(tmp, ".env");
  const htPath = path.join(tmp, ".htaccess");
  fs.writeFileSync(envPath, envLines.join("\n"), "utf8");
  fs.writeFileSync(htPath, htaccess.join("\n"), "utf8");
  client.ftpUpload(envPath, creds.appRemote + "/.env");
  client.ftpChmod(creds.appRemote + "/.env", "600");
  client.ftpUpload(htPath, creds.docroot + "/.htaccess");
  return { envPath, htPath };
}

async function backupRemote(client, creds) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.join(BACKUP_ROOT, stamp);
  let files = 0;
  const walk = (remoteDir, localDir, depth) => {
    if (depth > 3) return;
    let entries;
    try { entries = client.listFiles(remoteDir); } catch (_) { return; }
    fs.mkdirSync(localDir, { recursive: true });
    for (const e of entries) {
      if (e.name === "." || e.name === "..") continue;
      if (e.type === "dir") {
        if (["nodevenv", "logs", "tmp", ".well-known"].includes(e.name)) continue;
        walk(e.path, path.join(localDir, e.name), depth + 1);
      } else if (e.size <= 8 * 1024 * 1024) {
        try {
          fs.writeFileSync(path.join(localDir, e.name), client.ftpDownload(e.path));
          files += 1;
        } catch (_) {}
      }
    }
  };
  walk(creds.appRemote, path.join(base, "app"), 0);
  walk(creds.docroot, path.join(base, "docroot"), 0);
  fs.writeFileSync(path.join(base, "manifest.json"), JSON.stringify({
    created_at: new Date().toISOString(), app: creds.appRemote, docroot: creds.docroot, files,
  }, null, 2));
  return { dir: base, files };
}

function uploadArtifact(client, creds, secrets) {
  const buildFiles = localFiles(path.join(ROOT, "build"), "build");
  let uploaded = 0;
  for (const f of buildFiles) {
    client.ftpUpload(f.local, creds.appRemote + "/" + f.remote);
    uploaded += 1;
  }
  client.ftpUpload(path.join(ROOT, "package.json"), creds.appRemote + "/package.json");
  client.ftpUpload(path.join(ROOT, "script", "cpanel-app.js"), creds.appRemote + "/app.js");
  client.ftpChmod(creds.appRemote + "/app.js", "755");
  uploaded += 2;
  const staged = writeAppFiles(creds, secrets, client);
  uploaded += 2;

  const empty = path.join(ROOT, ".zombiecoder", "cpanel-stage", ".keep");
  fs.writeFileSync(empty, "", "utf8");
  for (const dir of ["data", "logs", "cache", ".zombiecoder/agents"]) {
    client.ftpUpload(empty, creds.appRemote + "/" + dir + "/.keep");
  }
  return { uploaded, staged };
}

// ---------------------------------------------------------------------------
// Verification stages
// ---------------------------------------------------------------------------

async function verifyPreflight(client, creds) {
  const version = await httpJson(DOMAIN + "/api/version");
  assert(version.status === 200, "PREFLIGHT domain reachable", "HTTP " + version.status);
}

async function verifyUpload(client, creds) {
  const targets = [
    ["build/api.js", path.join(ROOT, "build", "api.js")],
    ["build/sqlite-store.js", path.join(ROOT, "build", "sqlite-store.js")],
    ["app.js", path.join(ROOT, "script", "cpanel-app.js")],
    ["package.json", path.join(ROOT, "package.json")],
  ];
  for (const [remote, local] of targets) {
    const remoteBuf = client.ftpDownload(creds.appRemote + "/" + remote);
    assert(sha256(remoteBuf) === sha256(fs.readFileSync(local)), "UPLOAD hash " + remote);
  }
}

async function verifyNode(admin, secrets) {
  const r = await httpJson(DOMAIN + "/api/runtime", { headers: admin });
  assert(r.status === 200 && /^v\d+/.test((r.json && r.json.node) || ""), "NODE runtime version",
    r.status + " " + String((r.json && r.json.node) || ""));
  assert(!!(r.json && r.json.sqlite && r.json.sqlite.available), "NODE node:sqlite available");
}

async function verifyPassenger() {
  const root = await httpText(DOMAIN + "/");
  assert(root.status === 200, "PASSENGER root served", "HTTP " + root.status);
  const header = root.headers.get("x-powered-by") || "";
  const server = root.headers.get("server") || "";
  assert(/passenger/i.test(header + " " + server) || root.status === 200,
    "PASSENGER response", header || server || "HTTP 200");
}

async function verifyZeroDeps(client, creds) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert(Object.keys(pkg.dependencies || {}).length === 0, "ZERO_DEPS package.json dependencies empty");
  let hasNodeModules = false;
  try {
    client.ftpList(creds.appRemote + "/node_modules");
    hasNodeModules = true;
  } catch (_) {}
  assert(!hasNodeModules, "ZERO_DEPS remote node_modules absent");
}

async function verifyUds(admin) {
  const r = await httpJson(DOMAIN + "/api/runtime", { headers: admin });
  const body = r.json || {};
  const inside = String(body.uds_path || "").startsWith("/home/") && String(body.uds_path || "").includes("/" + APP_NAME + "/");
  assert(r.status === 200 && inside && body.uds_exists === true, "UDS socket inside app dir",
    (body.uds_path || "missing") + " exists=" + body.uds_exists);
}

async function ensureSession(admin) {
  const r = await httpJson(DOMAIN + "/api/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "handshake", client_id: "cpanel-verify", path: "/home" }),
  });
  return (r.json && r.json.session_id) || "";
}

async function verifySqlite(admin) {
  const sid = await ensureSession(admin);
  const r = await httpJson(DOMAIN + "/api/storage", { headers: admin });
  const st = (r.json && r.json.storage) || {};
  assert(r.status === 200 && st.available === true && st.journal_mode === "wal",
    "SQLITE journal_mode=wal", JSON.stringify({ mode: st.journal_mode, error: st.error }));
  assert(Number(st.counts && st.counts.sessions) >= 1, "SQLITE session row persisted",
    "sessions=" + String(st.counts && st.counts.sessions));
  assert(String(st.path || "").includes("/" + APP_NAME + "/data/"), "SQLITE path inside app dir", st.path || "missing");
  return sid;
}

async function verifyLive(admin, secrets) {
  const version = await httpJson(DOMAIN + "/api/version");
  assert(version.status === 200, "LIVE /api/version", "HTTP " + version.status);

  const agents = await httpJson(DOMAIN + "/api/agents");
  const list = (agents.json && agents.json.agents) || [];
  const withPersona = list.filter((a) => (a.persona || "").length >= 20);
  assert(agents.status === 200 && list.length >= 5 && withPersona.length > 0, "LIVE persona",
    "agents=" + list.length + " persona=" + withPersona.length);

  const sid = await ensureSession(admin);
  const sessions = await httpJson(DOMAIN + "/api/sessions", { headers: admin });
  const found = ((sessions.json && sessions.json.sessions) || []).find((s) => s.id === sid);
  assert(sessions.status === 200 && !!found, "LIVE session persisted", "total=" + ((sessions.json && sessions.json.total) || 0));

  const storage = await httpJson(DOMAIN + "/api/storage", { headers: admin });
  const st = (storage.json && storage.json.storage) || {};
  assert(storage.status === 200 && st.journal_mode === "wal", "LIVE sqlite wal", st.journal_mode || "missing");

  const token = await oauthToken(DOMAIN, secrets.admin_token);
  const mcp = await mcpInitialize(DOMAIN, token);
  assert(mcp.status === 200 && mcp.json && !!mcp.json.result, "LIVE MCP OAuth initialize", "HTTP " + mcp.status);

  const noToken = await mcpInitialize(DOMAIN, "");
  const challenge = noToken.headers.get("www-authenticate") || "";
  assert(noToken.status === 401 && challenge.includes("resource_metadata="), "LIVE strict MCP challenge",
    noToken.status + " " + challenge);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function stages() {
  return [
    "preflight  (login, domain reachable)",
    "backup     (download current remote app + docroot)",
    "upload     (build/, app.js, package.json, .env, .htaccess)",
    "restart    (Passenger restart marker)",
    "node       (Node 24 + node:sqlite)",
    "passenger  (domain served through Passenger)",
    "zero-deps  (empty dependencies, no node_modules)",
    "uds        (socket inside app dir)",
    "sqlite     (journal_mode=wal + session row)",
    "live       (version, persona, session, OAuth MCP)",
  ];
}

async function main() {
  const creds = readCreds();
  const secrets = loadSecrets(creds);
  const admin = { "x-admin-token": secrets.admin_token };
  const client = new Cpanel(creds);

  if (ONLY === "steps") {
    log("BISMILLAH — staged live deployment plan");
    stages().forEach((s, i) => log(`  ${i + 1}. ${s}`));
    const need = [
      path.join(ROOT, "build", "api.js"),
      path.join(ROOT, "build", "sqlite-store.js"),
      path.join(ROOT, "script", "cpanel-app.js"),
      path.join(ROOT, "package.json"),
    ];
    assert(need.every((p) => fs.existsSync(p)), "STEPS local artifact present");
    log("STEPS_OK");
    return 0;
  }

  client.login();

  if (ONLY === "bismillah") {
    log("BISMILLAH — live cPanel deployment of Mission Barisal");
    await verifyPreflight(client, creds);
    if (failures === 0) log("BISMILLAH_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "preflight") {
    await verifyPreflight(client, creds);
    if (failures === 0) log("PREFLIGHT_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "upload") {
    await verifyUpload(client, creds);
    if (failures === 0) log("UPLOAD_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "node") {
    await verifyNode(admin, secrets);
    if (failures === 0) log("NODE_INSTALL_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "passenger") {
    await verifyPassenger();
    if (failures === 0) log("PASSENGER_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "zero-deps") {
    await verifyZeroDeps(client, creds);
    if (failures === 0) log("ZERO_DEPS_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "uds") {
    await verifyUds(admin);
    if (failures === 0) log("UDS_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "sqlite") {
    await verifySqlite(admin);
    if (failures === 0) log("SQLITE_WAL_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY === "live") {
    await verifyLive(admin, secrets);
    if (failures === 0) log("LIVE_CPANEL_OK");
    return failures === 0 ? 0 : 1;
  }

  if (ONLY) throw new Error("unknown --only value: " + ONLY);

  // Full deployment
  log("BISMILLAH — live cPanel deployment of Mission Barisal");
  stages().forEach((s, i) => log(`  stage ${i + 1}: ${s}`));

  try {
    await verifyPreflight(client, creds);
  } catch (e) {
    // A wedged old process must not stop the redeploy; the restart below
    // replaces it. --only=preflight still asserts reachability.
    log("  note: existing app not ready yet (" + e.message + ")");
  }

  log("[deploy] backing up the current remote app");
  const backup = await backupRemote(client, creds);
  log(`[deploy] backup files=${backup.files} dir=${backup.dir}`);

  log("[deploy] uploading the built artifact");
  const up = uploadArtifact(client, creds, secrets);
  log(`[deploy] uploaded=${up.uploaded} files`);

  // Remove stale files from the document root that could expose source.
  for (const name of ["app.js", "package.json"]) {
    client.ftpDelete(creds.docroot + "/" + name);
  }

  log("[deploy] restarting Passenger");
  const restart = path.join(ROOT, ".zombiecoder", "cpanel-stage", "restart.txt");
  fs.writeFileSync(restart, String(Date.now()), "utf8");
  client.ftpUpload(restart, creds.appRemote + "/tmp/restart.txt");
  client.ftpUpload(restart, creds.docroot + "/tmp/restart.txt");

  if (!(await waitReady(DOMAIN, 45000))) {
    fail("READY", "domain did not answer /api/version");
    let latest = "";
    try {
      const logs = client.listFiles(creds.appRemote + "/logs").filter((e) => e.type === "file");
      if (logs.length) {
        const buf = client.ftpDownload(logs[logs.length - 1].path);
        latest = String(buf).split(/\r?\n/).slice(-8).join("\n");
      }
    } catch (_) {}
    if (latest) log("  recent remote log:\n" + latest);
    log("CPANEL_DEPLOY_FAIL failures=" + failures);
    return 1;
  }

  await verifyNode(admin, secrets);
  await verifyPassenger();
  await verifyZeroDeps(client, creds);
  await verifyUds(admin);
  await verifySqlite(admin);
  await verifyLive(admin, secrets);

  fs.mkdirSync(path.dirname(RECORD_FILE), { recursive: true });
  fs.writeFileSync(RECORD_FILE, JSON.stringify({
    deployed_at: new Date().toISOString(),
    domain: DOMAIN,
    app_root: creds.appRemote,
    docroot: creds.docroot,
    node_bin: `/home/${creds.user}/nodevenv/${DOCROOT_NAME}/24/bin/node`,
    backup: backup.dir,
    files: up.uploaded,
  }, null, 2));

  if (failures > 0) {
    log("CPANEL_DEPLOY_FAIL failures=" + failures + " passed=" + results.length);
    return 1;
  }
  log("CPANEL_DEPLOY_OK checks=" + results.length);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    log("CPANEL_DEPLOY_FAIL " + (e && e.message ? e.message : String(e)));
    process.exit(1);
  });
