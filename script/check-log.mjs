#!/usr/bin/env node
// script/check-log.mjs — prove the MCP client path is healthy in a real log.
//
// Requires at least one SSOT_LOADED line and one POST /mcp status 200 line in
// the newest file under logs/. Prints MCP_REQUEST_LOG_OK only then.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOG_DIR = path.join(ROOT, "logs");

function fail(msg) {
  console.error("CHECK_LOG_FAIL " + msg);
  process.exit(1);
}

if (!fs.existsSync(LOG_DIR)) fail("no logs directory at " + path.relative(ROOT, LOG_DIR));
const logs = fs
  .readdirSync(LOG_DIR)
  .filter((name) => name.endsWith(".log"))
  .map((name) => path.join(LOG_DIR, name))
  .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

if (logs.length === 0) fail("no *.log files under logs/ yet; start the server and retry");

let ssot = null;
let post = null;
let source = null;
for (const file of logs) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (const line of lines) {
    if (!ssot && line.includes("SSOT_LOADED")) ssot = { file, line };
    if (
      !post &&
      /POST/.test(line) &&
      /\/mcp/.test(line) &&
      /\b200\b/.test(line)
    ) {
      post = { file, line };
    }
    if (ssot && post) break;
  }
  if (ssot && post) { source = file; break; }
}

if (!ssot) fail("no SSOT_LOADED line in logs");
if (!post) fail("no POST /mcp status 200 line in logs");

console.log("  ok   SSOT_LOADED in " + path.relative(ROOT, ssot.file));
console.log("  ok   POST /mcp status 200 in " + path.relative(ROOT, post.file));
console.log("MCP_REQUEST_LOG_OK");
