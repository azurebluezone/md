#!/usr/bin/env node
// script/build.mjs — verify the origin, then assemble a clean self-contained build.
// Zero external dependencies: only Node built-ins are allowed in the copied runtime.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = path.resolve(__dirname, "..");
const BUILD = path.join(ORIGIN, "build");
const VERIFY_ONLY = process.argv.includes("--verify-only");

const FILES = [
  "api.js",
  "oauth-server.js",
  "sqlite-store.js",
  "start.js",
  "mcp-client.js",
  "external-mcp.js",
  "port-runtime.js",
  "note-store.js",
  "domain-config.js",
  "PERSONAS.md",
];
const DIRS = ["external mcp", "public", "skills"];
const CORE = new Set([
  "fs", "path", "os", "http", "https", "url", "crypto", "net", "tls",
  "child_process", "readline", "events", "stream", "util", "zlib", "buffer",
  "string_decoder", "querystring", "dns", "assert", "timers",
  "worker_threads", "perf_hooks",
]);

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function walk(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function originJsFiles() {
  const files = [];
  for (const name of FILES) if (name.endsWith(".js")) files.push(path.join(ORIGIN, name));
  for (const dir of DIRS) {
    for (const file of walk(path.join(ORIGIN, dir))) {
      if (file.endsWith(".js")) files.push(file);
    }
  }
  return files;
}

function verifyOrigin() {
  const errors = [];
  if (fs.existsSync(path.join(ORIGIN, "node_modules"))) {
    errors.push("origin/node_modules exists (scattered dependency tree)");
  }
  const files = originJsFiles();
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const re = /require\(\s*["']([^"']+)["']\s*\)/g;
    let match;
    while ((match = re.exec(src))) {
      const mod = match[1];
      if (mod.startsWith(".") || mod.startsWith("node:") || CORE.has(mod)) continue;
      errors.push(`${path.relative(ORIGIN, file)}: bare require("${mod}")`);
    }
  }
  if (errors.length > 0) {
    console.error("ORIGIN_VERIFY_FAIL");
    for (const error of errors) console.error(" - " + error);
    process.exit(1);
  }
  console.log(`ORIGIN_VERIFIED origin=${ORIGIN} js_files=${files.length} node=${process.version}`);
}

function prepareBuildDir() {
  if (!fs.existsSync(BUILD)) return;
  const manifest = path.join(BUILD, "BUILD_MANIFEST.json");
  if (fs.existsSync(manifest)) {
    fs.rmSync(BUILD, { recursive: true, force: true });
    return;
  }
  const backup = path.join(ORIGIN, `build.bak-${Date.now()}`);
  fs.renameSync(BUILD, backup);
  console.log(`BACKUP_UNRELATED_BUILD -> ${path.relative(ORIGIN, backup)}`);
}

function copyRuntime() {
  fs.mkdirSync(BUILD, { recursive: true });
  for (const name of FILES) {
    fs.copyFileSync(path.join(ORIGIN, name), path.join(BUILD, name));
  }
  for (const dir of DIRS) {
    const src = path.join(ORIGIN, dir);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(BUILD, dir), { recursive: true });
  }
  const envLink = path.join(BUILD, ".env");
  try { fs.rmSync(envLink, { force: true }); } catch {}
  fs.symlinkSync(path.join("..", ".env"), envLink, "file");
}

function patchSelfMcpUrl() {
  const file = path.join(BUILD, "external mcp", "servers.json");
  if (!fs.existsSync(file)) return false;
  const before = fs.readFileSync(file, "utf8");
  if (before.includes("${MCP_SELF_PORT}")) return true;
  const after = before.replace(
    /"url"\s*:\s*"http:\/\/localhost:\d+\/mcp"/,
    '"url": "http://127.0.0.1:${MCP_SELF_PORT}/mcp"',
  );
  if (after === before) return false;
  fs.writeFileSync(file, after);
  return true;
}

function syntaxCheck() {
  let count = 0;
  for (const file of walk(BUILD)) {
    if (!file.endsWith(".js")) continue;
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    count++;
  }
  return count;
}

function writeManifest(patchApplied, checked) {
  const files = walk(BUILD)
    .filter((file) => !file.endsWith("BUILD_MANIFEST.json"))
    .sort()
    .map((file) => ({
      path: path.relative(BUILD, file),
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    }));
  const manifest = {
    origin: ORIGIN,
    build: BUILD,
    builtAt: new Date().toISOString(),
    node: process.version,
    syntaxChecked: checked,
    transformations: [
      "external mcp/servers.json self URL -> http://127.0.0.1:${MCP_SELF_PORT}/mcp",
      "build/.env -> symlink to origin ../.env",
    ],
    selfMcpUrlPatched: patchApplied,
    files,
  };
  fs.writeFileSync(
    path.join(BUILD, "BUILD_MANIFEST.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
  return files.length;
}

verifyOrigin();
if (VERIFY_ONLY) process.exit(0);
prepareBuildDir();
copyRuntime();
const patchApplied = patchSelfMcpUrl();
const checked = syntaxCheck();
const fileCount = writeManifest(patchApplied, checked);
console.log(`BUILD_OK path=${BUILD} files=${fileCount} syntax_checked=${checked}`);
