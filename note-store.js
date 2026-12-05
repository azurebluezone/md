const fs = require("fs");
const path = require("path");

let notesDir = path.resolve(process.cwd(), "data", "notes");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function initNoteStore(options = {}) {
  try {
    if (options.dir) notesDir = path.resolve(options.dir);
    ensureDir(notesDir);
    const files = fs.readdirSync(notesDir).filter((name) => name.endsWith(".json"));
    let noteCount = 0;
    for (const name of files) {
      try {
        const value = JSON.parse(fs.readFileSync(path.join(notesDir, name), "utf8"));
        if (Array.isArray(value)) noteCount += value.length;
        else if (value && typeof value === "object") noteCount += 1;
      } catch (_) {}
    }
    return { ok: true, noteCount, dir: notesDir };
  } catch (err) {
    return { ok: false, error: err.message, noteCount: 0, dir: notesDir };
  }
}

function getNotesDir() {
  return notesDir;
}

module.exports = { initNoteStore, getNotesDir };
