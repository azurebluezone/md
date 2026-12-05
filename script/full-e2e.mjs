#!/usr/bin/env node
// script/full-e2e.mjs — top-to-bottom proof on the BUILT artifact.
//
// Layers, in order: health, OAuth 2.1, MCP non-streaming (POST /mcp),
// MCP streaming (GET /mcp SSE), persona, session, memory, strict /mcp
// challenge, and a real headless Chromium client that loads the dashboard
// and fetches live JSON. --only=push proves the commit is on origin/main.
//
// Usage:
//   node script/full-e2e.mjs                 full suite -> FULL_E2E_OK
//   node script/full-e2e.mjs --only=layers   all non-browser layers -> LAYERS_OK
//   node script/full-e2e.mjs --only=health|mcp|stream|persona|session|memory|browser
//   node script/full-e2e.mjs --only=push     clean tree + remote head -> PUSHED_OK

import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const ONLY = onlyArg ? onlyArg.split("=")[1] : "";
const MODE = ONLY || "full";
const ADMIN_TOKEN = "full-e2e-admin-token";
const REMOTE = "https://github.com/azurebluezone/md.git";

const children = [];
const results = [];
let failures = 0;

function log(line) { process.stdout.write(line + "\n"); }
function ok(name) { results.push(name); log("  ok " + name); }
function bad(name, detail) { failures += 1; log("  FAIL " + name + (detail ? " — " + detail : "")); }
function assert(cond, name, detail) { cond ? ok(name) : bad(name, detail); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256b64url(v) { return crypto.createHash("sha256").update(v).digest("base64url"); }

async function http(url, options = {}) {
  const res = await fetch(url, { redirect: "manual", ...options });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

const form = (o) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(o).toString(),
});

function pick(html, name) {
  const m = html.match(new RegExp('name="' + name + '" value="([^"]+)"'));
  return m ? m[1] : "";
}

async function waitReady(base, ms) {
  const until = Date.now() + (ms || 25000);
  while (Date.now() < until) {
    try { if ((await http(base + "/api/version")).status === 200) return true; } catch (_) {}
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
    ALLOWED_DIRS: ROOT,
    ADMIN_TOKEN,
    OAUTH_REQUIRE_TOKEN: strict ? "1" : "0",
    WATCHDOG_INTERVAL: "600000",
    NODE_ENV: "test",
  });
  const child = spawn(process.execPath, ["build/api.js"], {
    cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const tail = { out: "", err: "" };
  child.stdout.on("data", (d) => { tail.out = (tail.out + d.toString()).slice(-5000); });
  child.stderr.on("data", (d) => { tail.err = (tail.err + d.toString()).slice(-5000); });
  const entry = { child, tail, port };
  children.push(entry);
  return entry;
}

async function stopServer(entry) {
  if (!entry || entry.child.exitCode !== null) return;
  entry.child.kill("SIGTERM");
  const until = Date.now() + 4000;
  while (entry.child.exitCode === null && Date.now() < until) await sleep(100);
  if (entry.child.exitCode === null) entry.child.kill("SIGKILL");
}

async function stopAll() { for (const c of children) await stopServer(c); }

function freshDataDir(name) {
  const dir = path.join(ROOT, ".zombiecoder", "full-e2e", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ---------------------------------------------------------------------------
// MCP + OAuth helpers
// ---------------------------------------------------------------------------

async function mcp(base, payload, extraHeaders) {
  return http(base + "/mcp", {
    method: "POST",
    headers: Object.assign({ "Content-Type": "application/json", Accept: "application/json" }, extraHeaders || {}),
    body: JSON.stringify(payload),
  });
}

async function mcpInitialize(base, token) {
  const headers = token ? { Authorization: "Bearer " + token } : {};
  return mcp(base, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "full-e2e", version: "1.0.0" } },
  }, headers);
}

async function mcpCall(base, id, name, args) {
  return mcp(base, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args || {} } });
}

async function registerClient(base, redirectUri) {
  return http(base + "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri], client_name: "full-e2e-client",
      token_endpoint_auth_method: "none", response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
    }),
  });
}

async function beginConsent(base, client, redirectUri) {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const qs = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: redirectUri,
    state: "full-e2e", code_challenge: sha256b64url(verifier),
    code_challenge_method: "S256", scope: "mcp", resource: base + "/mcp",
  });
  const page = await http(base + "/authorize?" + qs.toString());
  return { verifier, page, consentId: pick(page.text, "consent_id"), csrf: pick(page.text, "csrf") };
}

async function getToken(base, redirectUri) {
  const reg = await registerClient(base, redirectUri);
  if (reg.status !== 201) throw new Error("DCR failed: " + reg.status + " " + reg.text.slice(0, 200));
  const client = JSON.parse(reg.text);
  const flow = await beginConsent(base, client, redirectUri);
  if (flow.page.status !== 200) throw new Error("consent page failed: " + flow.page.status);
  const approved = await http(base + "/authorize", form({
    consent_id: flow.consentId, csrf: flow.csrf, decision: "approve", admin_token: ADMIN_TOKEN,
  }));
  const code = new URL(approved.headers.get("location") || "http://x/").searchParams.get("code") || "";
  if (!code) throw new Error("no code: " + approved.status);
  const tok = await http(base + "/token", form({
    grant_type: "authorization_code", code, redirect_uri: redirectUri,
    client_id: client.client_id, code_verifier: flow.verifier,
  }));
  if (tok.status !== 200) throw new Error("token failed: " + tok.status + " " + tok.text.slice(0, 200));
  return { client, tokens: JSON.parse(tok.text) };
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

async function testHealth(base) {
  const v = await http(base + "/api/version");
  let body = {};
  try { body = JSON.parse(v.text); } catch (_) {}
  assert(v.status === 200 && (body.version || body.name || body.ok !== undefined),
    "HEALTH /api/version", v.status + " " + v.text.slice(0, 120));
  const s = await http(base + "/status");
  assert(s.status === 200, "HEALTH /status", String(s.status));
  return body;
}

async function testOAuth(base) {
  const meta = await http(base + "/.well-known/oauth-authorization-server");
  let m = {};
  try { m = JSON.parse(meta.text); } catch (_) {}
  assert(meta.status === 200 && !!m.registration_endpoint &&
    (m.code_challenge_methods_supported || []).includes("S256"), "OAUTH metadata");

  const pr = await http(base + "/.well-known/oauth-protected-resource/mcp");
  let p = {};
  try { p = JSON.parse(pr.text); } catch (_) {}
  assert(pr.status === 200 && p.resource === base + "/mcp", "OAUTH resource metadata", pr.text.slice(0, 120));

  const ctx = await getToken(base, "http://127.0.0.1:45990/callback");
  assert(!!ctx.tokens.access_token && ctx.tokens.token_type === "Bearer", "OAUTH token issued");

  const init = await mcpInitialize(base, ctx.tokens.access_token);
  assert(init.status === 200 && JSON.parse(init.text).result, "OAUTH bearer on /mcp", String(init.status));
}

async function testMcp(base) {
  const init = await mcpInitialize(base);
  let i = {};
  try { i = JSON.parse(init.text); } catch (_) {}
  assert(init.status === 200 && !!i.result && !!i.result.protocolVersion, "MCP initialize", init.text.slice(0, 160));

  const list = await mcp(base, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  let l = {};
  try { l = JSON.parse(list.text); } catch (_) {}
  const tools = (l.result && l.result.tools) || [];
  assert(list.status === 200 && tools.length >= 40, "MCP tools/list", "tools=" + tools.length);

  const call = await mcpCall(base, 3, "get_working_dir", {});
  let c = {};
  try { c = JSON.parse(call.text); } catch (_) {}
  const content = (c.result && c.result.content) || [];
  assert(call.status === 200 && content.length > 0, "MCP tools/call get_working_dir",
    call.text.slice(0, 160));
  return tools.length;
}

async function testStream(base) {
  const ac = new AbortController();
  let res;
  try {
    res = await fetch(base + "/mcp", { headers: { Accept: "text/event-stream" }, signal: ac.signal });
  } catch (e) {
    bad("STREAM GET /mcp connect", e.message);
    return;
  }
  const ctype = res.headers.get("content-type") || "";
  assert(res.status === 200 && ctype.includes("text/event-stream"), "STREAM SSE headers", res.status + " " + ctype);

  let text = "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const until = Date.now() + 8000;
  try {
    while (Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.includes("event: endpoint") && text.includes("event: tools")) break;
    }
  } catch (_) { /* aborted after the expected frames */ }
  ac.abort();

  const hasEndpoint = text.includes("event: endpoint");
  const hasTools = text.includes("event: tools");
  const toolCount = (text.match(/"name":"[a-z_]+"/g) || []).length;
  assert(hasEndpoint && hasTools && toolCount >= 40, "STREAM tool list frames",
    "endpoint=" + hasEndpoint + " tools=" + hasTools + " count=" + toolCount);

  // A modern client may ask for both; the server must not fail the request.
  const dual = await mcp(base, { jsonrpc: "2.0", id: 9, method: "tools/list" },
    { Accept: "application/json, text/event-stream" });
  assert(dual.status === 200, "STREAM dual Accept", String(dual.status));
}

async function testPersona(base) {
  const r = await http(base + "/api/agents");
  let body = {};
  try { body = JSON.parse(r.text); } catch (_) {}
  const agents = body.agents || [];
  const withPersona = agents.filter((a) => (a.persona || "").length >= 20);
  assert(r.status === 200 && agents.length >= 5 && withPersona.length > 0,
    "PERSONA /api/agents", "count=" + agents.length + " withPersona=" + withPersona.length);

  const status = await http(base + "/api/admin/agents-status");
  let sb = {};
  try { sb = JSON.parse(status.text); } catch (_) {}
  assert(status.status === 200 && (sb.agents || []).length === agents.length,
    "PERSONA agent status", String(status.status));
}

async function handshake(base, clientId) {
  const r = await http(base + "/api/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "handshake", client_id: clientId, path: ROOT }),
  });
  let body = {};
  try { body = JSON.parse(r.text); } catch (_) {}
  assert(r.status === 200 && !!body.session_id, "SESSION handshake", r.status + " " + r.text.slice(0, 120));
  assert(body.identity && body.identity.client === clientId, "SESSION identity",
    JSON.stringify(body.identity || {}));
  return body.session_id || "";
}

async function testSession(base) {
  const sid = await handshake(base, "full-e2e");
  if (!sid) return "";
  const list = await http(base + "/api/sessions");
  let lb = {};
  try { lb = JSON.parse(list.text); } catch (_) {}
  const found = (lb.sessions || []).find((s) => s.id === sid);
  assert(list.status === 200 && !!found, "SESSION listed", "total=" + (lb.total || 0));
  assert(found && found.client_id === "full-e2e", "SESSION stored client_id",
    found ? String(found.client_id) : "missing");

  const detail = await http(base + "/api/sessions/" + sid);
  let db = {};
  try { db = JSON.parse(detail.text); } catch (_) {}
  assert(detail.status === 200 && db.session && db.session.id === sid, "SESSION detail", String(detail.status));

  const mem = await http(base + "/api/sessions/" + sid + "/memory");
  assert(mem.status === 200, "SESSION memory sub-resource", String(mem.status));
  return sid;
}

async function testMemory(base, sid) {
  const mem = await http(base + "/api/memory");
  let mb = {};
  try { mb = JSON.parse(mem.text); } catch (_) {}
  assert(mem.status === 200 && mb.ok === true, "MEMORY /api/memory", String(mem.status));

  const syl = await http(base + "/api/syllabus");
  let sb = {};
  try { sb = JSON.parse(syl.text); } catch (_) {}
  assert(syl.status === 200 && sb.ok === true && (sb.syllabus || "").length > 100,
    "MEMORY /api/syllabus", "len=" + String((sb.syllabus || "").length));

  const call = await mcpCall(base, 4, "get_memory", { session_id: sid || "default" });
  let cb = {};
  try { cb = JSON.parse(call.text); } catch (_) {}
  assert(call.status === 200 && !!cb.result, "MEMORY MCP get_memory", call.text.slice(0, 160));
}

async function testStrict(baseStrict) {
  const noAuth = await mcpInitialize(baseStrict);
  const challenge = noAuth.headers.get("www-authenticate") || "";
  assert(noAuth.status === 401 && challenge.includes("resource_metadata="),
    "STRICT 401 challenge", noAuth.status + " " + challenge);

  const ctx = await getToken(baseStrict, "http://127.0.0.1:45998/callback");
  const withToken = await mcpInitialize(baseStrict, ctx.tokens.access_token);
  assert(withToken.status === 200 && JSON.parse(withToken.text).result,
    "STRICT bearer accepted", String(withToken.status));
}

// ---------------------------------------------------------------------------
// Browser (headless Chromium over CDP)
// ---------------------------------------------------------------------------

function findChrome() {
  const candidates = [];
  const pw = path.join(os.homedir(), ".cache", "ms-playwright");
  if (fs.existsSync(pw)) {
    for (const dir of fs.readdirSync(pw)) {
      candidates.push(
        path.join(pw, dir, "chrome-linux64", "chrome"),
        path.join(pw, dir, "chrome-linux", "chrome"),
        path.join(pw, dir, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      );
    }
  }
  candidates.push(
    "/usr/bin/chromium", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
  );
  for (const p of candidates) {
    // Skip distro shims (for example the Ubuntu snap wrapper) that are tiny
    // scripts and cannot launch without an installed snap.
    try {
      if (fs.existsSync(p) && fs.statSync(p).size > 1024 * 1024) return p;
    } catch (_) { /* next candidate */ }
  }
  return "";
}

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let id = 0;
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    }
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("cdp websocket failed")));
  });
  return {
    send(method, params) {
      const mid = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(mid); reject(new Error("cdp timeout " + method)); }, 15000);
        pending.set(mid, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
      });
    },
    close() { try { ws.close(); } catch (_) {} },
  };
}

async function testBrowser(base, version) {
  const bin = findChrome();
  if (!bin) { bad("BROWSER binary", "no chromium found"); return; }
  log("  browser: " + bin);

  const profile = path.join(ROOT, ".zombiecoder", "full-e2e", "browser-profile");
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });

  const chrome = spawn(bin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--disable-extensions", "--no-first-run", "--remote-debugging-port=0",
    "--remote-allow-origins=*", "--user-data-dir=" + profile, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  chrome.stderr.on("data", (d) => { stderr = (stderr + d.toString()).slice(-2000); });

  let cdp = null;
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    const until = Date.now() + 15000;
    while (!fs.existsSync(portFile) && Date.now() < until) await sleep(200);
    if (!fs.existsSync(portFile)) throw new Error("DevToolsActivePort missing: " + stderr.slice(-300));
    const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();

    const targets = JSON.parse((await http("http://127.0.0.1:" + port + "/json/list")).text);
    const page = targets.find((t) => t.type === "page");
    if (!page) throw new Error("no page target");

    cdp = await cdpConnect(page.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: base + "/" });

    const readyUntil = Date.now() + 15000;
    let ready = "";
    while (Date.now() < readyUntil) {
      const r = await cdp.send("Runtime.evaluate", { expression: "document.readyState", returnByValue: true });
      ready = r && r.result ? r.result.value : "";
      if (ready === "complete") break;
      await sleep(200);
    }
    assert(ready === "complete", "BROWSER page load", ready);

    const info = await cdp.send("Runtime.evaluate", {
      expression: "({title: document.title, nodes: document.querySelectorAll('*').length, buttons: document.querySelectorAll('button').length, text: document.body.innerText.length})",
      returnByValue: true,
    });
    const iv = (info && info.result && info.result.value) || {};
    assert(!!iv.title && iv.nodes >= 20 && iv.text >= 50, "BROWSER dashboard render",
      JSON.stringify(iv));

    const live = await cdp.send("Runtime.evaluate", {
      expression: "fetch('/api/version').then(r=>r.json()).then(j=>({status:200,version:j.version||''})).catch(e=>({status:0,error:String(e)}))",
      awaitPromise: true, returnByValue: true,
    });
    const lv = (live && live.result && live.result.value) || {};
    assert(lv.status === 200 && (!version || !lv.version || lv.version === version),
      "BROWSER live fetch /api/version", JSON.stringify(lv));

    const agents = await cdp.send("Runtime.evaluate", {
      expression: "fetch('/api/agents').then(r=>r.json()).then(j=>({status:200,count:(j.agents||[]).length,persona:(j.agents||[]).filter(a=>(a.persona||'').length>20).length})).catch(e=>({status:0,error:String(e)}))",
      awaitPromise: true, returnByValue: true,
    });
    const av = (agents && agents.result && agents.result.value) || {};
    assert(av.status === 200 && av.count >= 5 && av.persona > 0, "BROWSER live fetch /api/agents",
      JSON.stringify(av));

    await cdp.send("Page.navigate", { url: base + "/api/admin" });
    let adminText = "";
    const adminUntil = Date.now() + 15000;
    while (Date.now() < adminUntil) {
      const r = await cdp.send("Runtime.evaluate", {
        expression: "({ready: document.readyState, text: document.body.innerText.length, hasSession: document.body.innerText.includes('Session')})",
        returnByValue: true,
      });
      const v = (r && r.result && r.result.value) || {};
      if (v.ready === "complete" && v.text > 100) { adminText = v; break; }
      await sleep(200);
    }
    assert(adminText && adminText.text > 100, "BROWSER admin page", JSON.stringify(adminText));
  } catch (e) {
    bad("BROWSER run", (e && e.message ? e.message : String(e)) + " " + stderr.slice(-200));
  } finally {
    if (cdp) cdp.close();
    if (chrome.exitCode === null) { chrome.kill("SIGKILL"); }
    await sleep(200);
  }
}

// ---------------------------------------------------------------------------
// Push proof
// ---------------------------------------------------------------------------

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function testPush() {
  let dirty = "";
  try { dirty = git(["status", "--porcelain"]); } catch (e) { bad("PUSH git status", e.message); }
  assert(dirty === "", "PUSH working tree clean", dirty.slice(0, 200).replace(/\n/g, " "));
  const local = git(["rev-parse", "HEAD"]);
  const remote = git(["ls-remote", REMOTE, "refs/heads/main"]).split(/\s+/)[0];
  assert(!!local && local === remote, "PUSH remote main == local HEAD",
    "local=" + local.slice(0, 12) + " remote=" + String(remote).slice(0, 12));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const portA = 3960 + (process.pid % 30);
const portB = portA + 1;
const baseA = "http://127.0.0.1:" + portA;
const baseB = "http://127.0.0.1:" + portB;

function buildArtifact(force) {
  if (!force && fs.existsSync(path.join(ROOT, "build", "api.js"))) return;
  log("[full-e2e] building the artifact");
  execFileSync(process.execPath, [path.join("script", "build.mjs")], {
    cwd: ROOT, stdio: ["ignore", "ignore", "inherit"],
  });
}

try {
  if (MODE === "push") {
    testPush();
  } else {
    buildArtifact(true);
    if (!fs.existsSync(path.join(ROOT, "build", "oauth-server.js"))) {
      throw new Error("build/oauth-server.js missing");
    }
    const dirA = freshDataDir("a");
    startServer(portA, dirA, false);
    if (!(await waitReady(baseA))) throw new Error("server A did not start on " + portA);
    log("[full-e2e] server A ready on " + portA);

    if (MODE === "health") {
      await testHealth(baseA);
    } else if (MODE === "mcp") {
      await testHealth(baseA);
      await testMcp(baseA);
    } else if (MODE === "stream") {
      await testStream(baseA);
    } else if (MODE === "persona") {
      await testPersona(baseA);
    } else if (MODE === "session") {
      await testSession(baseA);
    } else if (MODE === "memory") {
      const sid = await handshake(baseA, "full-e2e");
      await testMemory(baseA, sid);
    } else if (MODE === "browser") {
      const v = (await testHealth(baseA)) || {};
      await testBrowser(baseA, v.version || "");
    } else if (MODE === "layers" || MODE === "full") {
      const health = await testHealth(baseA);
      await testOAuth(baseA);
      const toolCount = await testMcp(baseA);
      await testStream(baseA);
      await testPersona(baseA);
      const sid = await testSession(baseA);
      await testMemory(baseA, sid);
      log("  tools=" + toolCount + " session=" + String(sid).slice(0, 8));

      const dirB = freshDataDir("b");
      startServer(portB, dirB, true);
      if (!(await waitReady(baseB))) throw new Error("server B did not start on " + portB);
      await testStrict(baseB);
      await stopServer(children[children.length - 1]);

      if (MODE === "full") {
        await testBrowser(baseA, health.version || "");
        testPush();
      }
    } else {
      throw new Error("unknown --only value: " + MODE);
    }
  }
} catch (e) {
  bad("EXCEPTION", e && e.message ? e.message : String(e));
} finally {
  await stopAll();
}

if (failures > 0) {
  log("FULL_E2E_FAIL failures=" + failures + " passed=" + results.length);
  process.exit(1);
}

const MARKERS = {
  health: "HEALTH_OK",
  mcp: "MCP_OK",
  stream: "STREAM_OK",
  persona: "PERSONA_OK",
  session: "SESSION_OK",
  memory: "MEMORY_OK",
  browser: "BROWSER_OK",
  layers: "LAYERS_OK",
  push: "PUSHED_OK",
  full: "FULL_E2E_OK",
};
log(MARKERS[MODE] + " checks=" + results.length);
process.exit(0);
