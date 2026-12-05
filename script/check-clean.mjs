#!/usr/bin/env node
// script/check-clean.mjs — whole-tree scan for hardcoded values.
//
// Scans every shipped file (runtime, config, public pages, docs, installer)
// and fails when it finds an absolute filesystem path literal or the dead
// 5030 endpoint. Ignored state (build, logs, data, cache, .env) and the
// developer checks under script/ are not scanned; those checks must name the
// banned patterns themselves.
//
// Prints scanned=N absolute_paths=0 stale_endpoints=0 and CLEAN_TREE_OK only
// when the whole shipped tree is clean.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_DIRS = new Set([
  ".git",
  "build",
  "node_modules",
  ".zombiecoder",
  "data",
  "logs",
  "cache",
  ".idea",
  ".vscode",
  "script",
]);
const SKIP_FILES = new Set([".env"]);
function skipFile(name) {
  if (name === ".env.example") return false;
  return SKIP_FILES.has(name) || name.startsWith(".env.");
}

// Built from fragments so this scanner does not flag itself.
const ABSOLUTE_PATH = new RegExp("\\/(?:home|Users|root)\\/|[A-Za-z]:\\\\\\\\[A-Za-z0-9_.-]+\\\\\\\\");
const STALE_ENDPOINT = new RegExp("\\b" + "50" + "30" + "\\b");
// A stale hosted gateway must never be shipped as the default again.
const STALE_REMOTE = new RegExp("infinite" + "earningzone");

function isBinary(file) {
  const fd = fs.openSync(file, "r");
  const buf = Buffer.alloc(1024);
  const read = fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  for (let i = 0; i < read; i++) if (buf[i] === 0) return true;
  return false;
}

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
    } else if (entry.isFile()) {
      if (skipFile(entry.name)) continue;
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = walk(ROOT, []);
const offenders = [];
let scanned = 0;

for (const file of files) {
  let raw;
  try {
    if (isBinary(file)) continue;
    raw = fs.readFileSync(file, "utf8");
  } catch {
    continue;
  }
  scanned++;
  const rel = path.relative(ROOT, file);
  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (ABSOLUTE_PATH.test(lines[i])) offenders.push(`${rel}:${i + 1}: absolute path`);
    if (STALE_ENDPOINT.test(lines[i])) offenders.push(`${rel}:${i + 1}: dead 5030 endpoint`);
    if (STALE_REMOTE.test(lines[i])) offenders.push(`${rel}:${i + 1}: stale remote gateway`);
  }
}

const absolute = offenders.filter((o) => o.endsWith("absolute path")).length;
const stale = offenders.filter((o) => o.endsWith("dead 5030 endpoint")).length;
const staleRemote = offenders.filter((o) => o.endsWith("stale remote gateway")).length;
const staleDoc = fs.existsSync(path.join(ROOT, "external mcp", "README.md"));

console.log(`SCAN scanned=${scanned} absolute_paths=${absolute} stale_endpoints=${stale} stale_remotes=${staleRemote} stale_setup_doc=${staleDoc ? 1 : 0}`);

if (offenders.length > 0 || staleDoc) {
  for (const offender of offenders) console.error("  " + offender);
  if (staleDoc) console.error("  external mcp/README.md: stale setup doc");
  console.error("CLEAN_TREE_FAIL");
  process.exit(1);
}

console.log("CLEAN_TREE_OK");
