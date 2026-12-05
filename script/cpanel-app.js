#!/usr/bin/env node
"use strict";
// =============================================================================
// script/cpanel-app.js — Passenger startup file for cPanel.
//
// Passenger loads this file from the application root. It loads the app's
// .env, pins every writable path inside the application root (so CageFS and
// open_basedir never point at /tmp), and then boots the real server.
// =============================================================================

const fs = require("fs");
const path = require("path");

const ROOT = __dirname;

function loadEnvFile(file) {
  try {
    if (!fs.existsSync(file)) return;
    const content = fs.readFileSync(file, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const text = line.trim();
      if (!text || text.startsWith("#")) continue;
      const eq = text.indexOf("=");
      if (eq === -1) continue;
      const key = text.slice(0, eq).trim();
      let value = text.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (_) {
    /* keep booting; diagnostics will show the missing env */
  }
}

loadEnvFile(path.join(ROOT, ".env"));

const env = process.env;
env.NODE_ENV = env.NODE_ENV || "production";
env.APP_ROOT = ROOT;
env.APP_URL = env.APP_URL || "https://bd.missionbarisal.site";
env.OAUTH_ISSUER = env.OAUTH_ISSUER || env.APP_URL;
env.DATA_DIR = env.DATA_DIR || path.join(ROOT, "data");
env.LOG_DIR = env.LOG_DIR || path.join(ROOT, "logs");
env.CACHE_DIR = env.CACHE_DIR || path.join(ROOT, "cache");
env.UDS_PATH = env.UDS_PATH || path.join(env.DATA_DIR, "mcp.sock");
env.SKILLS_DIR = env.SKILLS_DIR || path.join(ROOT, "build", "skills");
env.PERSONAS_FILE = env.PERSONAS_FILE || path.join(ROOT, "build", "PERSONAS.md");
env.SQLITE_PATH = env.SQLITE_PATH || path.join(env.DATA_DIR, "mission.db");
// Passenger spawns this file; the HTTP server must call listen(port) without a
// host so Passenger's loader can intercept it.
env.PASSENGER_MODE = "1";
// Passenger runs the file directly; the server binds loopback and Passenger
// proxies the domain to it (verified on the host).
if (!env.PORT) env.PORT = "3000";
if (!env.WATCHDOG_INTERVAL || env.WATCHDOG_INTERVAL === "0") env.WATCHDOG_INTERVAL = "300000";

for (const dir of [
  env.DATA_DIR,
  env.LOG_DIR,
  env.CACHE_DIR,
  path.join(ROOT, ".zombiecoder", "agents"),
]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {
    /* reported by the runtime endpoint */
  }
}

process.chdir(ROOT);
require("./build/api.js");
