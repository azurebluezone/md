#!/usr/bin/env node
// script/check-editors.mjs — validate the generated editor MCP configs.
//
//   node script/check-editors.mjs --dir <install>            both editors
//   node script/check-editors.mjs --dir <install> --vscode
//   node script/check-editors.mjs --dir <install> --opencode
import fs from "node:fs";
import path from "node:path";

function arg(name, fallback) {
  const prefix = `--${name}=`;
  const inline = process.argv.find((a) => a.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const idx = process.argv.indexOf(`--${name}`);
  const next = idx === -1 ? undefined : process.argv[idx + 1];
  if (next && !next.startsWith("--")) return next;
  return fallback;
}

const DIR = path.resolve(arg("dir", "."));
const ONLY_VSCODE = process.argv.includes("--vscode");
const ONLY_OPENCODE = process.argv.includes("--opencode");
const DO_VSCODE = ONLY_VSCODE || !ONLY_OPENCODE;
const DO_OPENCODE = ONLY_OPENCODE || !ONLY_VSCODE;

function fail(msg) {
  console.error("EDITOR_CHECK_FAIL " + msg);
  process.exit(1);
}

function readJson(rel) {
  const file = path.join(DIR, rel);
  if (!fs.existsSync(file)) fail(`missing ${rel} in ${DIR}`);
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    fail(`invalid JSON in ${rel}: ${err.message}`);
  }
}

if (DO_VSCODE) {
  const config = readJson(".vscode/mcp.json");
  const server = config?.servers?.["mission-barisal"];
  if (!server) fail(".vscode/mcp.json has no servers.mission-barisal");
  if (server.type !== "http") fail(`.vscode/mcp.json type is ${server.type}, expected http`);
  if (typeof server.url !== "string" || !server.url.endsWith("/mcp")) {
    fail(".vscode/mcp.json url must end with /mcp");
  }
  console.log(`  ok vscode -> ${server.url} (http)`);
  console.log("VSCODE_CONFIG_OK");
}

if (DO_OPENCODE) {
  const config = readJson("opencode.json");
  const server = config?.mcp?.servers?.["mission-barisal"];
  if (!server) fail("opencode.json has no mcp.servers.mission-barisal");
  if (server.type !== "remote") fail(`opencode.json type is ${server.type}, expected remote`);
  if (typeof server.url !== "string" || !server.url.endsWith("/mcp")) {
    fail("opencode.json url must end with /mcp");
  }
  console.log(`  ok opencode -> ${server.url} (remote)`);
  console.log("OPENCODE_LOCAL_OK");
}
