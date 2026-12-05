#!/usr/bin/env node
// script/check-configs.mjs — validate the shipped MCP config templates.
//
// Fails unless every template points at an HTTP /mcp endpoint and no file
// advertises the dead 5030 port. Prints JETBRAINS_CONFIG_OK on success.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function readJson(rel) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    errors.push(`${rel}: missing`);
    return null;
  }
  const raw = fs.readFileSync(file, "utf8");
  if (/5030/.test(raw)) errors.push(`${rel}: still advertises 5030`);
  try {
    return JSON.parse(raw);
  } catch (err) {
    errors.push(`${rel}: invalid JSON (${err.message})`);
    return null;
  }
}

const jetbrains = readJson("config/jetbrains.mcp.json");
if (jetbrains) {
  const server = jetbrains?.mcpServers?.["mission-barisal"];
  if (!server) errors.push("config/jetbrains.mcp.json: missing mcpServers.mission-barisal");
  else if (typeof server.url !== "string" || !server.url.endsWith("/mcp"))
    errors.push("config/jetbrains.mcp.json: url must end with /mcp");
}

const jetbrainsLocal = readJson("config/jetbrains.local.json");
if (jetbrainsLocal) {
  const url = jetbrainsLocal?.mcpServers?.["mission-barisal"]?.url;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(String(url || "")))
    errors.push("config/jetbrains.local.json: expected http://127.0.0.1:<port>/mcp");
}

const opencode = readJson("config/opencode.mcp.json");
if (opencode) {
  const server = opencode?.mcp?.servers?.["mission-barisal"];
  if (!server) errors.push("config/opencode.mcp.json: missing mcp.servers.mission-barisal");
  else {
    if (server.type !== "remote") errors.push("config/opencode.mcp.json: type must be remote");
    if (typeof server.url !== "string" || !server.url.includes("/mcp"))
      errors.push("config/opencode.mcp.json: url must contain /mcp");
  }
}

if (errors.length > 0) {
  console.error("CHECK_CONFIGS_FAIL");
  for (const error of errors) console.error(" - " + error);
  process.exit(1);
}

console.log("  ok   JetBrains template: http streamable /mcp");
console.log("  ok   OpenCode template: remote /mcp");
console.log("JETBRAINS_CONFIG_OK");
