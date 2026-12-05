#!/usr/bin/env node
// 
// port-runtime.js — Runtime Port Locker & Boot Resolver (Zero-Dependency)

'use strict';

const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_PORT = 5010;
const MAX_HISTORY = 10;
const FILE_NAME = "port-runtime.json";

function load(dataDir) {
  const file = path.join(dataDir, FILE_NAME);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || !Number.isInteger(parsed.lastPort)) throw new Error("bad shape");
    return parsed;
  } catch (e) {
    // corrupt lock → never silently lose the port: surface it loudly + quarantine
    console.warn("[port-runtime] WARNING: corrupt " + FILE_NAME + " (" + e.message + ") — rename to .corrupt-<ts> and fall back");
    try { fs.renameSync(file, file + ".corrupt-" + Date.now()); } catch (_) {}
    return {};
  }
}

// Atomic write: tmp + fsync + rename — a crash mid-write can no longer corrupt the lock.
function persist(dataDir, data) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, FILE_NAME);
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  try {
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    console.warn("[port-runtime] persist FAILED (" + e.code + ":" + e.message + ") — previous lock preserved, boot continues");
  }
}

// Inter-process critical section: exclusive lock file held during recordBoot+migrate.
// Zero-dep (no flock): 'wx' create + remove. If held, wait up to LOCK_TIMEOUT for the owner.
const LOCK_TIMEOUT = 1500; // ms
function withLock(dataDir, fn) {
  const lockFile = path.join(dataDir, "port-runtime.lock");
  fs.mkdirSync(dataDir, { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try { return fn(); }
      finally { try { fs.unlinkSync(lockFile); } catch (_) {} }
    } catch (e) {
      if (e.code !== "EEXIST" && e.code !== "EACCES") throw e;
      if (Date.now() > deadline) { console.warn("[port-runtime] lock timeout — proceeding without lock (single-instance assumed)"); return fn(); }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); // sleep 25ms
    }
  }
}

/**
 * init({ envPort, dataDir, log })
 */
function init(opts) {
  if (!opts) opts = {};
  const dataDir = opts.dataDir || path.join(os.homedir(), ".zombiecoder");
  const log = opts.log || function () {};
  const state = load(dataDir);

  const envPort = opts.envPort ? parseInt(opts.envPort, 10) : NaN;
  const fromEnv = Number.isInteger(envPort) && envPort > 0;
  const requested = fromEnv ? envPort : state.lastPort ? state.lastPort : DEFAULT_PORT;
  const firstBoot = !state.lastPort;

  return {
    dataDir,
    resolvedPort: requested,
    lastPort: state.lastPort || null,
    firstBoot,

    /** Call right after the server actually binds. Locks the port + history. */
    recordBoot(actualPort) {
      const now = new Date().toISOString();
      const hist = Array.isArray(state.history) ? state.history.slice() : [];
      const last = state.lastPort;
      const changed = last !== null && last !== actualPort;
      if (last !== actualPort) hist.push({ port: actualPort, since: now, migratedFrom: last || null });
      while (hist.length > MAX_HISTORY) hist.shift();
      const next = { lastPort: actualPort, host: os.hostname(), bootedAt: now, updatedAt: now, history: hist };
      withLock(dataDir, () => {
        // re-read fresh state inside the lock (TOCTOU guard): merge history timestamps
        const fresh = load(dataDir);
        if (fresh.lastPort && fresh.lastPort !== state.lastPort) {
          for (const h of fresh.history || []) {
            if (!next.history.some((x) => x.port === h.port && x.since === h.since)) next.history.push(h);
          }
          while (next.history.length > MAX_HISTORY) next.history.shift();
        }
        persist(dataDir, next);
      });
      Object.assign(state, next);
      if (changed) {
        log("PORT_CHANGED", { from: last, to: actualPort });
      } else if (firstBoot) {
        log("PORT_LOCKED", { port: actualPort });
      } else {
        log("PORT_RESTORED", { port: actualPort, source: "last-run-lock" });
      }
      return { changed: !!changed, from: last, to: actualPort };
    },

    /**
     * Patch stale `localhost:<oldPort>` / `127.0.0.1:<oldPort>` references in
     * api.js's data/clients.json. Old ports are auto-derived: the previous
     * lastPort plus every recorded history port that differs from `toPort`.
     */
    migrateStalePorts(toPort) {
      const clientsFile = path.join(dataDir, "clients.json");
      if (!fs.existsSync(clientsFile)) return { file: null, fixed: 0 };
      return withLock(dataDir, () => {
        const stale = new Set([state.lastPort]);
        for (const h of state.history || []) stale.add(h.port);
        stale.delete(toPort);
        stale.delete(null);
        let raw = fs.readFileSync(clientsFile, "utf8");
        let fixed = 0;
        for (const sp of stale) {
          // word-boundary guard: do NOT touch 50105 when migrating 5010
          const re = new RegExp("(localhost|127\\.0\\.0\\.1):" + sp + "(?!\\d)", "g");
          const n = (raw.match(re) || []).length;
          if (n > 0) {
            raw = raw.replace(re, "$1:" + toPort);
            fixed += n;
          }
        }
        if (fixed > 0) {
          // atomic write for clients.json too (tmp+rename, crash-safe)
          const tmp = clientsFile + ".tmp-" + process.pid + "-" + Date.now();
          const fd = fs.openSync(tmp, "w");
          try { fs.writeFileSync(fd, raw, "utf8"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.renameSync(tmp, clientsFile);
        }
        return { file: clientsFile, fixed, stale: Array.from(stale) };
      });
    },

    /** Snapshot for GET /api/config/port */
    info() {
      return {
        currentPort: state.lastPort || null,
        resolvedPort: requested,
        defaultPort: DEFAULT_PORT,
        host: os.hostname(),
        updatedAt: state.updatedAt || null,
        history: state.history || [],
      };
    },
  };
}

module.exports = { init, DEFAULT_PORT, FILE_NAME };