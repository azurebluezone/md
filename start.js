#!/usr/bin/env node
// =============================================================================
// Mission Barisal v3 — Cross-Platform Start Script
// Entry point with two user-facing options:
//   1) CONFIG ALL  — write config.json to the OS default directory
//                    (Windows: %USERPROFILE%\.zombiecoder\, Linux/macOS: $HOME/.zombiecoder/)
//   2) START ALL   — load .env + config, then boot the main server (api.js)
// No hardcoded paths — every location is resolved at runtime per-OS.
// =============================================================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const { execSync, spawn } = require("child_process");

const VERSION = "3.0.0";
const CONFIG_DIR = path.join(os.homedir(), ".zombiecoder");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

// ---------------------------------------------------------------------------
// Environment loader (unchanged behavior, kept dependency-free)
// ---------------------------------------------------------------------------
function loadEnv() {
  try {
    const envPath = path.resolve(".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      for (const line of content.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("#")) continue;
        const eq = t.indexOf("=");
        if (eq === -1) continue;
        const k = t.slice(0, eq).trim();
        let v = t.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
          v = v.slice(1, -1);
        if (!process.env[k]) process.env[k] = v;
      }
      console.log("[ENV] Loaded:", envPath);
    }
  } catch (_) { }
}

// ---------------------------------------------------------------------------
// OS default directory resolution (no hardcoded C:\ or /home paths)
// ---------------------------------------------------------------------------
function getDefaultConfig() {
  return {
    version: VERSION,
    serverPort: Number(process.env.SERVER_PORT) || Number(process.env.PORT) || 3000,
    udsPort: Number(process.env.UDS_PORT) || 5100,
    udsPath:
      process.env.ZOMBIECODER_UDS_PATH ||
      path.join(os.tmpdir(), "zombiecoder", "mcp.sock"),
    workingDir: process.cwd(),
    homeDir: os.homedir(),
    createdAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// CONFIG ALL — write config.json to the OS default directory
// ---------------------------------------------------------------------------
function configAll() {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const cfg = getDefaultConfig();
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
    console.log("");
    console.log("[CONFIG ALL] config.json created at:");
    console.log("  " + CONFIG_PATH);
    console.log("");
    console.log("  serverPort :", cfg.serverPort);
    console.log("  udsPort    :", cfg.udsPort);
    console.log("  udsPath    :", cfg.udsPath);
    console.log("  workingDir :", cfg.workingDir);
    console.log("  homeDir    :", cfg.homeDir);
    console.log("");
    console.log("This location is OS-default (os.homedir()). The server and the");
    console.log("extension can both read it from any working directory.");
    return 0;
  } catch (err) {
    console.error("[CONFIG ALL] Failed:", err.message);
    return 1;
  }
}

// ---------------------------------------------------------------------------
// START ALL — load env + config, then boot the main server
// ---------------------------------------------------------------------------
function cleanupOldProcesses() {
  // Kill any previously-running server processes (api.js / hamba.js) and free the target port BEFORE booting fresh.
  // Cross-platform: Windows uses netstat + taskkill; Linux/macOS use
  // ss/ps + process.kill. The current process (this start.js) is never killed.
  const targetPort =
    Number(process.env.PORT) ||
    Number(process.env.SERVER_PORT) ||
    3000;
  console.log(
    "[CLEANUP] Scanning for old server processes on port " +
      targetPort +
      " ...",
  );
  const killed = new Set();

  const sleepMs = (ms) => {
    if (process.platform === "win32") {
      const t = Date.now();
      while (Date.now() - t < ms) {}
    } else {
      try {
        execSync("sleep " + (ms / 1000).toFixed(1));
      } catch (_) {}
    }
  };

  const findPidsOnPort = () => {
    const pids = new Set();
    try {
      const out =
        process.platform === "win32"
          ? execSync('netstat -ano | findstr ":' + targetPort + '"', {
              encoding: "utf8",
            })
          : execSync('ss -tlnp 2>/dev/null | grep ":' + targetPort + ' "', {
              encoding: "utf8",
            });
      if (process.platform === "win32") {
        for (const line of String(out).split("\n")) {
          const m = line.match(/LISTENING\s+(\d+)\s*$/);
          if (m) pids.add(parseInt(m[1], 10));
        }
      } else {
        for (const m of String(out).matchAll(/pid=(\d+)/g))
          pids.add(parseInt(m[1], 10));
      }
    } catch (_) {
      /* ss/netstat may not be present — ignore */
    }
    return [...pids];
  };

  const killPid = (pid, force) => {
    if (!pid || pid === process.pid || killed.has(pid)) return;
    killed.add(pid);
    try {
      if (process.platform === "win32") {
        execSync("taskkill /F /PID " + pid, { stdio: "ignore" });
      } else {
        try {
          process.kill(pid, force ? "SIGKILL" : "SIGTERM");
        } catch (_) {}
      }
      console.log(
        "[CLEANUP] Killed old process pid=" + pid + (force ? " (forced)" : ""),
      );
    } catch (_) {}
  };

  // 1) Kill whatever listens on the target port
  for (const pid of findPidsOnPort()) killPid(pid, false);

  // 2) Kill sibling server scripts in this project directory
  if (process.platform !== "win32") {
    try {
      const out = execSync(
        'ps -eo pid,args | grep -E "node .*(api|hamba|note-store)\\.js" | grep -v grep',
        { encoding: "utf8" },
      );
      for (const line of String(out).split("\n")) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const args = m[2] || "";
        if (pid === process.pid) continue;
        if (args.indexOf("start.js") !== -1) continue; // never kill this script
        // SAFETY: only kill server scripts from THIS project directory,
        // so a test run on an alternate port never kills a server that
        // is running from a different directory (e.g. the live 3000).
        if (args.indexOf(__dirname) === -1) continue;
        if (
          args.indexOf("api.js") !== -1 ||
          args.indexOf("hamba.js") !== -1
        ) {
          killPid(pid, false);
        }
      }
    } catch (_) {}
  }

  // 3) Wait for the port to free (up to ~5s), then force-kill leftovers
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (findPidsOnPort().length === 0) break;
    sleepMs(300);
  }
  for (const pid of findPidsOnPort()) killPid(pid, true);

  console.log("[CLEANUP] Port " + targetPort + " is free. Starting fresh ...");
}

function storeModels() {
  // Capture provider/model configuration from environment variables and
  // persist a snapshot so the configured models are stored / inspectable.
  // Mirrors what the server boots with (CUSTOM_PROVIDER_* + built-ins).
  try {
    const providers = {};
    for (const k of Object.keys(process.env)) {
      const m = k.match(/^CUSTOM_PROVIDER_(\d+)_NAME$/);
      if (m) {
        const n = m[1];
        const name = process.env[k];
        providers[name] = {
          name,
          url: process.env["CUSTOM_PROVIDER_" + n + "_URL"] || "",
          type: process.env["CUSTOM_PROVIDER_" + n + "_TYPE"] || "openai",
          priority: process.env["CUSTOM_PROVIDER_" + n + "_PRIORITY"] || "",
          models: String(process.env["CUSTOM_PROVIDER_" + n + "_MODELS"] || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        };
      }
    }
    const snapshot = {
      savedAt: new Date().toISOString(),
      port: process.env.PORT,
      appUrl: process.env.APP_URL,
      providers,
    };
    const outDir = path.join(__dirname, "data");
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, "startup-config.json");
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), "utf8");
    console.log("[STORE] Provider/model snapshot saved -> " + outPath);
  } catch (err) {
    console.warn("[STORE] Warning — could not save snapshot:", err.message);
  }
}

function startAll() {
  loadEnv();

  // ── Final required conditions (user-specified) ──
  process.env.PORT = process.env.PORT || "3000";
  process.env.APP_URL = process.env.APP_URL || "http://localhost:3000";
  console.log("[ENV] Final conditions -> PORT=" + process.env.PORT + " APP_URL=" + process.env.APP_URL);

  // Persist env-derived provider/model configuration ("store the models").
  storeModels();

  // Auto-ensure config exists in the OS default directory (idempotent).
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(getDefaultConfig(), null, 2), "utf8");
      console.log("[CONFIG] Auto-created:", CONFIG_PATH);
    } else {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      console.log("[CONFIG] Loaded:", CONFIG_PATH);
      // Env vars take priority over config.json (so PORT/SERVER_PORT in .env win)
      if (cfg.serverPort && !process.env.SERVER_PORT && !process.env.PORT) {
        process.env.PORT = String(cfg.serverPort);
      }
    }
  } catch (err) {
    console.warn("[CONFIG] Warning — continuing without config:", err.message);
  }

  console.log("[START ALL] Cleaning up old server processes ...");
  cleanupOldProcesses();
  console.log("[START ALL] Booting Mission Barisal v" + VERSION + " ...");
  require("./api.js");
}

// ---------------------------------------------------------------------------
// Interactive prompt (user-facing strings stay in English)
// ---------------------------------------------------------------------------
function showMenu() {
  console.log("");
  console.log("==============================================");
  console.log("  Mission Barisal v" + VERSION + " — Starter");
  console.log("==============================================");
  console.log("");
  console.log("  1) CONFIG ALL — write config to the OS default directory");
  console.log("                  Windows: %USERPROFILE%\\.zombiecoder\\");
  console.log("                  Linux  : $HOME/.zombiecoder/");
  console.log("  2) START ALL  — load .env + config, then boot the server");
  console.log("  0) Exit");
  console.log("");

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question("Choose an option (1/2/0): ", (answer) => {
    rl.close();
    const a = (answer || "").trim();
    if (a === "1") process.exitCode = configAll();
    else if (a === "2") startAll();
    else {
      console.log("Bye!");
      process.exit(0);
    }
  });
}

// ---------------------------------------------------------------------------
// CLI flag parsing (non-interactive mode)
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage:");
  console.log("  node start.js                  interactive menu (CONFIG ALL / START ALL)");
  console.log("  node start.js --config-all -c  run CONFIG ALL (write config.json)");
  console.log("  node start.js --start-all -s   run START ALL (boot the server)");
  process.exit(0);
}

if (args.includes("--config-all") || args.includes("-c")) {
  process.exitCode = configAll();
} else if (args.includes("--start-all") || args.includes("-s")) {
  startAll();
} else {
  showMenu();
}
