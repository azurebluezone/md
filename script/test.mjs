#!/usr/bin/env node
// script/test.mjs — real handshake probes for the built server and for Caddy.
//
// Node built-ins only: node:http / node:https / node:crypto. No dependency on the
// global fetch or WebSocket, so a self-signed Caddy certificate on --insecure is
// handled explicitly.
//
// Usage:
//   node script/test.mjs --check=server  --base http://127.0.0.1:3400
//   node script/test.mjs --check=mcp     --base http://127.0.0.1:3400
//   node script/test.mjs --check=sse     --base http://127.0.0.1:3400
//   node script/test.mjs --check=ws      --base http://127.0.0.1:3400
//   node script/test.mjs --check=clients --base http://127.0.0.1:3400
//   node script/test.mjs --check=caddy   --base https://localhost:8443 --insecure
//
// A marker is printed only when every assertion inside that check passed.

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  const next = idx === -1 ? undefined : process.argv[idx + 1];
  if (next && !next.startsWith("--")) return next;
  return fallback;
}
const CHECK = arg("check", "all");
const BASE = arg("base", "http://127.0.0.1:3400");
const INSECURE = process.argv.includes("--insecure");

function fail(msg) {
  console.error(`  FAIL ${msg}`);
  process.exit(1);
}
function ok(msg) {
  console.log(`  ok   ${msg}`);
}

function target(pathname) {
  const base = new URL(BASE);
  const u = new URL(pathname, base);
  return {
    secure: u.protocol === "https:",
    hostname: u.hostname,
    port: u.port || (u.protocol === "https:" ? 443 : 80),
    path: u.pathname + u.search,
  };
}

// ── Plain JSON request ─────────────────────────────────────────
function request(pathname, { method = "GET", headers = {}, body = null, timeout = 8000 } = {}) {
  const t = target(pathname);
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const hdrs = { ...headers };
    if (payload) {
      hdrs["Content-Type"] = "application/json";
      hdrs["Content-Length"] = String(payload.length);
    }
    const mod = t.secure ? https : http;
    const req = mod.request(
      {
        hostname: t.hostname,
        port: t.port,
        path: t.path,
        method,
        headers: hdrs,
        rejectUnauthorized: !INSECURE,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`timeout after ${timeout}ms`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ── MCP over HTTP ──────────────────────────────────────────────
let rpcId = 0;
function rpc(method, params, clientName) {
  return request("/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      ...(clientName ? { "X-MCP-Client-Name": clientName } : {}),
    },
    body: { jsonrpc: "2.0", id: ++rpcId, method, params: params || {} },
  });
}

async function initialize(clientName) {
  const res = await rpc(
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: clientName, version: "verify/1.0" },
    },
    clientName,
  );
  const body = parseJson(res.text);
  if (res.status !== 200) fail(`${clientName}: initialize HTTP ${res.status}`);
  if (!body || !body.result) fail(`${clientName}: initialize missing JSON-RPC result`);
  ok(`${clientName}: initialize HTTP 200`);
  return body.result;
}

async function initialized(clientName) {
  const res = await request("/mcp", {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      ...(clientName ? { "X-MCP-Client-Name": clientName } : {}),
    },
    body: { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
  });
  if (![200, 202, 204].includes(res.status)) {
    fail(`${clientName}: notifications/initialized HTTP ${res.status}`);
  }
  ok(`${clientName}: notifications/initialized HTTP ${res.status}`);
}

async function listTools(clientName, minimum = 24) {
  const res = await rpc("tools/list", {}, clientName);
  const body = parseJson(res.text);
  if (res.status !== 200) fail(`${clientName}: tools/list HTTP ${res.status}`);
  const tools = body?.result?.tools;
  if (!Array.isArray(tools)) fail(`${clientName}: tools/list has no tools array`);
  if (tools.length < minimum) {
    fail(`${clientName}: tools/list returned ${tools.length}, expected >= ${minimum}`);
  }
  ok(`${clientName}: tools/list ${tools.length} tools`);
  return tools;
}

async function handshake() {
  const res = await request("/api/connect", {
    method: "POST",
    body: { action: "handshake", client_id: "verify" },
  });
  const body = parseJson(res.text);
  if (res.status !== 200 || !body || !body.session_id) {
    fail(`/api/connect handshake failed HTTP ${res.status}`);
  }
  ok(`/api/connect handshake session_id=${String(body.session_id).slice(0, 10)}...`);
  return body;
}

// ── Client identities recorded by this origin ──────────────────
function knownClients() {
  const names = new Set();
  const file = path.join(ROOT, "data", "clients.json");
  if (fs.existsSync(file)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      const list = Array.isArray(data) ? data : data.clients || [];
      for (const c of list) if (c && typeof c.name === "string" && c.name) names.add(c.name);
    } catch (e) {
      console.warn(`  warn could not parse data/clients.json: ${e.message}`);
    }
  }
  names.add("mission-barisal");
  return [...names];
}

// ── SSE: first chunk of text/event-stream ──────────────────────
function sseFirstChunk(pathname, timeout = 6000) {
  const t = target(pathname);
  return new Promise((resolve, reject) => {
    const mod = t.secure ? https : http;
    const req = mod.request(
      {
        hostname: t.hostname,
        port: t.port,
        path: t.path,
        method: "GET",
        headers: { Accept: "text/event-stream" },
        rejectUnauthorized: !INSECURE,
      },
      (res) => {
        const type = res.headers["content-type"] || "";
        if (res.statusCode !== 200) {
          req.destroy();
          return reject(new Error(`GET ${pathname} HTTP ${res.statusCode}`));
        }
        if (!String(type).includes("text/event-stream")) {
          req.destroy();
          return reject(new Error(`GET ${pathname} content-type=${type}`));
        }
        let done = false;
        res.on("data", (chunk) => {
          if (done) return;
          done = true;
          resolve({ status: res.statusCode, contentType: type, chunk: chunk.toString("utf8") });
          req.destroy();
          res.destroy();
        });
        res.on("end", () => {
          if (!done) reject(new Error(`GET ${pathname} closed with no event data`));
        });
      },
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`SSE timeout after ${timeout}ms`)));
    req.on("error", (err) => {
      if (!done) reject(err);
    });
    req.end();
  });
}

// ── Raw WebSocket client (ws and wss) ──────────────────────────
function rawWebSocket(pathname, timeout = 8000) {
  const t = target(pathname);
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const pending = [];
    let waiter = null;
    let buf = Buffer.alloc(0);
    let socket = null;
    let settled = false;

    const timer = setTimeout(() => finish(new Error(`WebSocket timeout after ${timeout}ms`)), timeout);
    timer.unref?.();
    function finish(err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket && socket.destroy(); } catch {}
      if (err) reject(err);
    }

    function deliver(text) {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w.resolve(text);
      } else {
        pending.push(text);
      }
    }

    function decode() {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) return;
          mask = buf.slice(off, off + 4);
          off += 4;
        }
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.slice(off, off + len));
        buf = buf.slice(off + len);
        if (masked && mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        if (opcode === 0x8) return finish(new Error("server closed the socket"));
        if (opcode === 0x1) deliver(payload.toString("utf8"));
      }
    }

    function encode(text) {
      const payload = Buffer.from(text, "utf8");
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.from([0x81, 0x80 | payload.length]);
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      const masked = Buffer.from(payload);
      for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
      return Buffer.concat([header, mask, masked]);
    }

    const mod = t.secure ? https : http;
    const req = mod.request(
      {
        hostname: t.hostname,
        port: t.port,
        path: t.path,
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": key,
          "Sec-WebSocket-Version": "13",
        },
        rejectUnauthorized: !INSECURE,
      },
      (res) => finish(new Error(`expected 101 upgrade, got HTTP ${res.statusCode}`)),
    );

    req.on("upgrade", (res, sock, head) => {
      if (res.statusCode !== 101) return finish(new Error(`upgrade HTTP ${res.statusCode}`));
      socket = sock;
      if (head && head.length) buf = Buffer.concat([buf, head]);
      sock.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        decode();
      });
      sock.on("error", (err) => finish(err));
      sock.on("close", () => finish(new Error("socket closed before expected frame")));
      decode();
      resolve({
        send(text) { sock.write(encode(text)); },
        next() {
          if (pending.length > 0) return Promise.resolve(pending.shift());
          return new Promise((res2, rej2) => {
            waiter = { resolve: res2 };
            const t = setTimeout(() => {
              if (waiter) {
                waiter = null;
                rej2(new Error("WebSocket recv timeout"));
              }
            }, timeout);
            t.unref?.();
          });
        },
        close() { finish(null); },
      });
    });

    req.on("error", (err) => finish(err));
    req.end();
  });
}

// ── Checks ─────────────────────────────────────────────────────
async function checkServer() {
  const res = await request("/api/version");
  const body = parseJson(res.text);
  if (res.status !== 200 || !body || body.ok !== true) fail(`/api/version HTTP ${res.status}`);
  ok(`/api/version server=${body.server} version=${body.apiVersion}`);
  console.log("BUILD_SERVER_OK");
}

async function checkMcp() {
  await initialize("verify-mcp");
  await listTools("verify-mcp", 24);
  const session = await handshake();
  if (!Array.isArray(session.tools) || session.tools.length < 24) {
    fail(`handshake tools expected >= 24, got ${session.tools ? session.tools.length : "none"}`);
  }
  ok(`handshake tools ${session.tools.length}`);
  console.log("MCP_DIRECT_OK");
}

async function checkSse() {
  const ev = await sseFirstChunk("/mcp?client=verify-sse");
  ok(`GET /mcp ${ev.status} ${String(ev.contentType).split(";")[0]} first_chunk=${ev.chunk.length}B`);
  console.log("SSE_OK");
}

async function checkWs() {
  const session = await handshake();
  const ws = await rawWebSocket("/ws?client=verify");
  ws.send(JSON.stringify({ type: "auth", session_id: session.session_id }));
  const auth = parseJson(await ws.next());
  if (!auth || auth.type !== "auth_success") {
    ws.close();
    fail(`WebSocket auth failed: ${auth ? auth.type : "no response"}`);
  }
  ok("WebSocket upgrade 101 + auth_success");
  ws.send(JSON.stringify({ type: "ping" }));
  const pong = parseJson(await ws.next());
  ws.close();
  if (!pong || pong.type !== "pong") fail(`WebSocket ping failed: ${pong ? pong.type : "no response"}`);
  ok("WebSocket ping -> pong");
  console.log("WS_AUTH_OK");
}

async function checkClients() {
  const clients = knownClients();
  for (const name of clients) {
    await initialize(name);
    await initialized(name);
    await listTools(name, 24);
  }
  console.log(`CLIENTS_HANDSHAKE_OK clients=${clients.length} [${clients.join(", ")}]`);
}

async function checkCaddy() {
  await checkMcp();
  await checkSse();
  await checkWs();
  console.log("CADDY_HANDSHAKE_OK");
}

async function main() {
  console.log(`test check=${CHECK} base=${BASE} insecure=${INSECURE}`);
  switch (CHECK) {
    case "server": return checkServer();
    case "mcp":
    case "mcp-direct": return checkMcp();
    case "sse": return checkSse();
    case "ws": return checkWs();
    case "clients": return checkClients();
    case "caddy": return checkCaddy();
    case "all":
      await checkServer();
      await checkMcp();
      await checkSse();
      await checkWs();
      await checkClients();
      return;
    default:
      fail(`unknown --check=${CHECK}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`  FAIL ${err.message}`);
    process.exit(1);
  });
