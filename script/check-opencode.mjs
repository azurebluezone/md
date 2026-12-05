#!/usr/bin/env node
// script/check-opencode.mjs — prove the OpenCode MCP entry resolves to the
// local built gateway.
//
// It performs a throwaway --config-only install into .zombiecoder/tmp, reads the
// generated opencode.json, and asserts mcp.servers["mission-barisal"] is a
// remote server whose url is http://127.0.0.1:<port>/mcp.
//
// The user-level ~/.config/opencode/opencode.json is reported for information;
// it lives outside the repository, so this check never rewrites it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = process.env.OPENCODE_CHECK_PORT || "3911";
const TMP = path.join(ROOT, ".zombiecoder", "tmp", "opencode-check");

function fail(msg) {
  console.error("OPENCODE_CHECK_FAIL " + msg);
  process.exit(1);
}

fs.rmSync(TMP, { recursive: true, force: true });
const run = spawnSync(
  "bash",
  ["install.sh", "--dir", TMP, "--port", PORT, "--config-only", "--no-service"],
  { cwd: ROOT, encoding: "utf8" },
);
if (run.status !== 0) {
  process.stdout.write(run.stdout || "");
  process.stderr.write(run.stderr || "");
  fail("install.sh --config-only exited " + run.status);
}

const file = path.join(TMP, "opencode.json");
if (!fs.existsSync(file)) fail("no opencode.json in the generated install");
const config = JSON.parse(fs.readFileSync(file, "utf8"));
const server = config?.mcp?.servers?.["mission-barisal"];
if (!server) fail("generated opencode.json has no mcp.servers.mission-barisal");
if (server.type !== "remote") fail("mission-barisal type must be remote, got " + server.type);
const expected = `http://127.0.0.1:${PORT}/mcp`;
if (server.url !== expected) fail(`url is ${server.url}, expected ${expected}`);

console.log(`  ok   project opencode.json -> ${server.url} (remote)`);

const globalFile = path.join(os.homedir(), ".config", "opencode", "opencode.json");
if (fs.existsSync(globalFile)) {
  try {
    const globalConfig = JSON.parse(fs.readFileSync(globalFile, "utf8"));
    const globalServer = globalConfig?.mcp?.servers?.["mission-barisal"];
    if (globalServer?.url) {
      console.log(`  info user opencode.json -> ${globalServer.url}`);
      if (!String(globalServer.url).startsWith("http://127.0.0.1:")) {
        console.log("  note project opencode.json takes precedence for this directory");
      }
    }
  } catch {
    console.log("  info user opencode.json is not readable JSON; skipped");
  }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log("OPENCODE_CONFIG_OK");
