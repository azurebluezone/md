#!/usr/bin/env node
// script/e2e-agents.mjs — real MCP traffic as several distinct agents.
//
// For every client identity: initialize, notifications/initialized,
// tools/list, then a real tools/call. A marker is printed only when every
// agent completed the full path without a JSON-RPC error.
//
// Usage:
//   node script/e2e-agents.mjs --base http://127.0.0.1:3920
//   node script/e2e-agents.mjs --base http://127.0.0.1:3920 --clients jetbrains
import http from "node:http";
import https from "node:https";

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  const next = idx === -1 ? undefined : process.argv[idx + 1];
  if (next && !next.startsWith("--")) return next;
  return fallback;
}

const BASE = arg("base", "http://127.0.0.1:3920");
const INSECURE = process.argv.includes("--insecure");
const CLIENTS = (arg("clients", "mission-barisal,vscode-agent-host,opencode,jetbrains,probe"))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const MINIMUM = Number(arg("minimum", "24"));
const TOOL = arg("tool", "get_working_dir");

function fail(msg) {
  console.error(`  FAIL ${msg}`);
  process.exit(1);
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

function request(pathname, { method = "GET", body = null, timeout = 10000 } = {}) {
  const t = target(pathname);
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: "application/json, text/event-stream" };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.length);
    }
    const mod = t.secure ? https : http;
    const req = mod.request(
      {
        hostname: t.hostname,
        port: t.port,
        path: t.path,
        method,
        headers,
        rejectUnauthorized: !INSECURE,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(timeout, () => req.destroy(new Error(`timeout after ${timeout}ms`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseRpc(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      return JSON.parse(line.slice(5).trim());
    } catch {}
  }
  return null;
}

let rpcId = 0;
function rpc(method, params, clientName) {
  return request("/mcp", {
    method: "POST",
    headers: {
      "X-MCP-Client-Name": clientName,
    },
    body: { jsonrpc: "2.0", id: ++rpcId, method, params: params || {} },
  });
}

async function runAgent(name) {
  const init = await rpc(
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name, version: "e2e/1.0" },
    },
    name,
  );
  const initBody = parseRpc(init.text);
  if (init.status !== 200 || !initBody || !initBody.result) {
    fail(`${name}: initialize HTTP ${init.status}`);
  }

  const ready = await request("/mcp", {
    method: "POST",
    headers: { "X-MCP-Client-Name": name },
    body: { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
  });
  if (![200, 202, 204].includes(ready.status)) {
    fail(`${name}: notifications/initialized HTTP ${ready.status}`);
  }

  const listed = await rpc("tools/list", {}, name);
  const listBody = parseRpc(listed.text);
  const tools = listBody?.result?.tools;
  if (listed.status !== 200 || !Array.isArray(tools)) fail(`${name}: tools/list failed`);
  if (tools.length < MINIMUM) fail(`${name}: ${tools.length} tools, need >= ${MINIMUM}`);
  const toolNames = tools.map((t) => t.name);
  if (!toolNames.includes(TOOL)) fail(`${name}: tool ${TOOL} is not exposed`);

  const called = await rpc("tools/call", { name: TOOL, arguments: {} }, name);
  const callBody = parseRpc(called.text);
  if (called.status !== 200) fail(`${name}: tools/call HTTP ${called.status}`);
  if (!callBody || callBody.error) fail(`${name}: tools/call error ${JSON.stringify(callBody?.error)}`);
  const result = callBody.result;
  if (!result || result.isError === true) fail(`${name}: tools/call returned an error result`);

  console.log(`  ok agent=${name} tools=${tools.length} tool=${TOOL} called`);
  return tools.length;
}

if (CLIENTS.length === 0) fail("no client identities given");
let smallest = Infinity;
for (const name of CLIENTS) {
  smallest = Math.min(smallest, await runAgent(name));
}
console.log(`AGENT_E2E_OK agents=${CLIENTS.length} tools=${smallest}`);
process.exit(0);
