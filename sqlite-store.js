"use strict";
// =============================================================================
// sqlite-store.js — one zero-dependency SQLite (WAL) store for the whole app.
//
// Uses Node's built-in `node:sqlite` (Node >= 22.5/24). No npm package, no
// binary download. When the runtime has no `node:sqlite`, every getter returns
// null so the caller can fall back to legacy files instead of crashing.
//
// Tables
//   sessions(id)          session records (was data/sessions.json)
//   clients(name)         connected client records (was data/clients.json)
//   kv(scope,key)         memory.json, session memory, archive index, misc
//   agent_memory(session,agent)  per-session per-agent conversation memory
//   archives(project,name)       session archive documents (was ctx_*.json)
//
// journal_mode is switched to WAL so readers never block the writer and the
// database survives process restarts under Passenger.
// =============================================================================

const fs = require("fs");
const path = require("path");

const state = {
  db: null,
  path: "",
  journal: "",
  error: null,
  opened: false,
  stats: { reads: 0, writes: 0 },
};

function resolvePath(opts) {
  if (opts && opts.path) return path.resolve(opts.path);
  if (process.env.SQLITE_PATH) return path.resolve(process.env.SQLITE_PATH);
  return path.resolve(process.env.DATA_DIR || "./data", "mission.db");
}

function open(opts) {
  if (state.db) return state;
  if (state.opened && state.error) return state; // do not retry in a hot loop
  state.opened = true;
  const file = resolvePath(opts);
  try {
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS app_sessions (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT,
        expires_at TEXT,
        status TEXT,
        updated_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_app_sessions_status ON app_sessions(status);

      CREATE TABLE IF NOT EXISTS clients (
        name TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS kv (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (scope, key)
      );

      CREATE TABLE IF NOT EXISTS agent_memory (
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (session_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS archives (
        project TEXT NOT NULL,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (project, name)
      );
    `);
    const row = db.prepare("PRAGMA journal_mode").get();
    state.db = db;
    state.path = file;
    state.journal = String((row && row.journal_mode) || "").toLowerCase();
    state.error = null;
  } catch (e) {
    state.error = e && e.message ? e.message : String(e);
    state.db = null;
  }
  return state;
}

function ready() {
  if (!state.opened) open();
  return !!state.db;
}

function error() {
  return state.error;
}

function dbPath() {
  return state.path;
}

function journalMode() {
  if (!ready()) return "unavailable";
  try {
    const row = state.db.prepare("PRAGMA journal_mode").get();
    return String((row && row.journal_mode) || "").toLowerCase();
  } catch (e) {
    return "unknown";
  }
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function now() {
  return Date.now();
}

function tx(fn) {
  state.db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    state.db.exec("COMMIT");
    return out;
  } catch (e) {
    try {
      state.db.exec("ROLLBACK");
    } catch (_) {}
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

function listSessions() {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    return state.db
      .prepare("SELECT data FROM app_sessions ORDER BY created_at ASC")
      .all()
      .map((r) => parse(r.data))
      .filter(Boolean);
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function replaceSessions(list) {
  if (!ready()) return false;
  try {
    const rows = Array.isArray(list) ? list : [];
    tx(() => {
      state.db.exec("DELETE FROM app_sessions");
      const stmt = state.db.prepare(
        "INSERT OR REPLACE INTO app_sessions (id, data, created_at, expires_at, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      );
      for (const s of rows) {
        if (!s || !s.id) continue;
        stmt.run(
          String(s.id),
          JSON.stringify(s),
          s.created_at || null,
          s.expires_at || null,
          s.status || null,
          now()
        );
      }
    });
    state.stats.writes += 1;
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

function listClients() {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    return state.db
      .prepare("SELECT data FROM clients ORDER BY name ASC")
      .all()
      .map((r) => parse(r.data))
      .filter(Boolean);
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function replaceClients(list) {
  if (!ready()) return false;
  try {
    const rows = Array.isArray(list) ? list : [];
    tx(() => {
      state.db.exec("DELETE FROM clients");
      const stmt = state.db.prepare(
        "INSERT OR REPLACE INTO clients (name, data, updated_at) VALUES (?, ?, ?)"
      );
      for (const c of rows) {
        if (!c) continue;
        const name = c.name || c.client_id;
        if (!name) continue;
        stmt.run(String(name), JSON.stringify(c), now());
      }
    });
    state.stats.writes += 1;
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

// ---------------------------------------------------------------------------
// Generic key/value documents (memory.json, session memory, index, misc)
// ---------------------------------------------------------------------------

function getKv(scope, key) {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    const row = state.db
      .prepare("SELECT value FROM kv WHERE scope = ? AND key = ?")
      .get(scope, key);
    return row ? parse(row.value) : null;
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function setKv(scope, key, value) {
  if (!ready()) return false;
  try {
    state.db
      .prepare(
        "INSERT INTO kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      )
      .run(scope, key, JSON.stringify(value), now());
    state.stats.writes += 1;
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

function getMemory(key) {
  return getKv("memory", key);
}

function setMemory(key, value) {
  return setKv("memory", key, value);
}

function getSessionMemory(sessionId) {
  return getKv("session_memory", sessionId);
}

function setSessionMemory(sessionId, value) {
  return setKv("session_memory", sessionId, value);
}

function getIndex(project) {
  return getKv("archive_index", project);
}

function setIndex(project, value) {
  return setKv("archive_index", project, value);
}

// ---------------------------------------------------------------------------
// Per-agent memory
// ---------------------------------------------------------------------------

function getAgentMemory(sessionId, agentId) {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    const row = state.db
      .prepare("SELECT data FROM agent_memory WHERE session_id = ? AND agent_id = ?")
      .get(sessionId, agentId);
    return row ? parse(row.data) : null;
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function setAgentMemory(sessionId, agentId, value) {
  if (!ready()) return false;
  try {
    state.db
      .prepare(
        "INSERT INTO agent_memory (session_id, agent_id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, agent_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at"
      )
      .run(sessionId, agentId, JSON.stringify(value), now());
    state.stats.writes += 1;
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

function listAgentMemory(sessionId) {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    const out = {};
    for (const row of state.db
      .prepare("SELECT agent_id, data FROM agent_memory WHERE session_id = ? ORDER BY agent_id")
      .all(sessionId)) {
      out[row.agent_id] = parse(row.data) || [];
    }
    return out;
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function sessionMemoryStats(sessionId) {
  if (!ready()) return null;
  try {
    let agentFiles = 0;
    let agentEntries = 0;
    for (const row of state.db
      .prepare("SELECT data FROM agent_memory WHERE session_id = ?")
      .all(sessionId)) {
      agentFiles += 1;
      const value = parse(row.data);
      if (Array.isArray(value)) agentEntries += value.length;
      else if (value) agentEntries += 1;
    }
    const global = getSessionMemory(sessionId);
    return {
      agent_files: agentFiles,
      agent_entries: agentEntries,
      global_entries: Array.isArray(global) ? global.length : 0,
    };
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session archives (was .zombiecoder/agents/sessions/ctx_*.json + _index.json)
// ---------------------------------------------------------------------------

function saveArchive(project, name, value) {
  if (!ready()) return false;
  try {
    state.db
      .prepare(
        "INSERT INTO archives (project, name, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project, name) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at"
      )
      .run(project, name, JSON.stringify(value), now());
    state.stats.writes += 1;
    return true;
  } catch (e) {
    state.error = e.message;
    return false;
  }
}

function listArchives(project, limit) {
  if (!ready()) return null;
  try {
    state.stats.reads += 1;
    const rows = state.db
      .prepare("SELECT name, data FROM archives WHERE project = ? ORDER BY name DESC")
      .all(project);
    const out = [];
    for (const row of rows) {
      const value = parse(row.data);
      if (value) out.push({ name: row.name, data: value });
      if (limit && out.length >= limit) break;
    }
    return out;
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

function getArchive(project, name) {
  if (!ready()) return null;
  try {
    const row = state.db
      .prepare("SELECT data FROM archives WHERE project = ? AND name = ?")
      .get(project, name);
    return row ? parse(row.data) : null;
  } catch (e) {
    state.error = e.message;
    return null;
  }
}

// ---------------------------------------------------------------------------
// Diagnostics (used by GET /api/storage)
// ---------------------------------------------------------------------------

function stats() {
  const ok = ready();
  const out = {
    driver: "node:sqlite",
    available: ok,
    path: state.path,
    journal_mode: ok ? journalMode() : "unavailable",
    wal: false,
    error: state.error,
    size_bytes: 0,
    wal_bytes: 0,
    counts: {},
    counters: { ...state.stats },
  };
  if (!ok) return out;
  try {
    out.wal = out.journal_mode === "wal";
    try {
      out.size_bytes = fs.statSync(state.path).size;
    } catch (_) {}
    try {
      out.wal_bytes = fs.statSync(state.path + "-wal").size;
    } catch (_) {}
    const count = (sql) => {
      try {
        const row = state.db.prepare(sql).get();
        return Number(row && row.n ? row.n : 0);
      } catch (_) {
        return 0;
      }
    };
    out.counts = {
      sessions: count("SELECT COUNT(*) AS n FROM app_sessions"),
      clients: count("SELECT COUNT(*) AS n FROM clients"),
      kv: count("SELECT COUNT(*) AS n FROM kv"),
      agent_memory: count("SELECT COUNT(*) AS n FROM agent_memory"),
      archives: count("SELECT COUNT(*) AS n FROM archives"),
    };
    try {
      out.counts.oauth_clients = count("SELECT COUNT(*) AS n FROM oauth_clients");
      out.counts.oauth_tokens = count("SELECT COUNT(*) AS n FROM oauth_tokens");
      out.counts.models = count("SELECT COUNT(*) AS n FROM models");
    } catch (_) {}
  } catch (e) {
    out.error = e.message;
  }
  return out;
}

module.exports = {
  open,
  ready,
  error,
  dbPath,
  journalMode,
  stats,
  listSessions,
  replaceSessions,
  listClients,
  replaceClients,
  getKv,
  setKv,
  getMemory,
  setMemory,
  getSessionMemory,
  setSessionMemory,
  getIndex,
  setIndex,
  getAgentMemory,
  setAgentMemory,
  listAgentMemory,
  sessionMemoryStats,
  saveArchive,
  listArchives,
  getArchive,
};
