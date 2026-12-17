/* SQLite storage (Node's built-in driver — nothing to install or run separately).
   One row per outlet visit, indexed by day; every write is a transaction, so a save is all-or-nothing. */
'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const FILES_DIR = path.join(DATA_DIR, 'files');
fs.mkdirSync(FILES_DIR, { recursive: true });

// The fields kept for every visit row — the same list the page uses (TVAParse.RAW_KEYS), in the same order.
const VISIT_COLS = ['date', 'state', 'franchise', 'franchiseId', 'route', 'routeCode', 'outlet', 'outletId', 'visicooler', 'employee', 'reportingTo',
  'durationMin', 'activity', 'orderTaken', 'beatPulse', 'target', 'totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved'];
const NUMERIC_COLS = new Set(['durationMin', 'target', 'totalCrate', 'orderValue', 'invoiceValue', 'collection', 'achieved']);

const db = new DatabaseSync(path.join(DATA_DIR, 'tva.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  PRAGMA busy_timeout = 8000;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY COLLATE NOCASE, role TEXT NOT NULL CHECK (role IN ('admin', 'viewer')),
    salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_seen TEXT);
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, username TEXT NOT NULL COLLATE NOCASE, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions (username);

  CREATE TABLE IF NOT EXISTS uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, file_name TEXT, stored_as TEXT, size INTEGER,
    row_count INTEGER, dates TEXT, warnings TEXT, uploaded_by TEXT, uploaded_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS days (
    dateKey INTEGER PRIMARY KEY, date TEXT NOT NULL, row_count INTEGER NOT NULL, upload_id INTEGER,
    file_name TEXT, uploaded_at TEXT NOT NULL, warnings TEXT);
  CREATE TABLE IF NOT EXISTS visits (
    id INTEGER PRIMARY KEY, dateKey INTEGER NOT NULL,
    ${VISIT_COLS.map((c) => `${c} ${NUMERIC_COLS.has(c) ? 'REAL' : 'TEXT'}`).join(', ')});
  CREATE INDEX IF NOT EXISTS visits_day ON visits (dateKey);

  CREATE TABLE IF NOT EXISTS reference (
    id INTEGER PRIMARY KEY CHECK (id = 1), file_name TEXT, months TEXT, outlet_count INTEGER, data TEXT NOT NULL,
    uploaded_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);

  CREATE TABLE IF NOT EXISTS pjp (
    employee TEXT NOT NULL, month TEXT NOT NULL, entries TEXT NOT NULL, file_name TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (employee, month));
  CREATE TABLE IF NOT EXISTS pjp_routes (
    employee TEXT NOT NULL, pjp_route TEXT NOT NULL, route TEXT NOT NULL, PRIMARY KEY (employee, pjp_route));

  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mail_schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, send_time TEXT NOT NULL, report_day TEXT NOT NULL DEFAULT 'today',
    recipients TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1, send_now INTEGER NOT NULL DEFAULT 0,
    last_status TEXT, last_sent_at TEXT, last_run_date TEXT);
`);

// All-or-nothing: either every statement inside fn is saved, or none is.
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (e2) { /* already rolled back */ } throw e; }
}

const now = () => new Date().toISOString();
const dateKey = (s) => { const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(s)); return m ? Number(m[3] + m[2] + m[1]) : 0; };
const keyToDate = (k) => { const s = String(k); return `${s.slice(6, 8)}-${s.slice(4, 6)}-${s.slice(0, 4)}`; };
const json = (s, fallback) => { try { return s == null ? fallback : JSON.parse(s); } catch (e) { return fallback; } };

// ---- days and visits ----
const q = {
  days: db.prepare('SELECT date, row_count, file_name, uploaded_at FROM days ORDER BY dateKey DESC'),
  day: db.prepare('SELECT * FROM days WHERE dateKey = ?'),
  visits: db.prepare(`SELECT ${VISIT_COLS.join(', ')} FROM visits WHERE dateKey = ? ORDER BY id`),
  visitsFrom: db.prepare(`SELECT ${VISIT_COLS.join(', ')} FROM visits WHERE dateKey >= ? ORDER BY dateKey, id`),
  newestDay: db.prepare('SELECT MAX(dateKey) AS k FROM days'),
  delVisits: db.prepare('DELETE FROM visits WHERE dateKey = ?'),
  insVisit: db.prepare(`INSERT INTO visits (dateKey, ${VISIT_COLS.join(', ')}) VALUES (?, ${VISIT_COLS.map(() => '?').join(', ')})`),
  putDay: db.prepare(`INSERT INTO days (dateKey, date, row_count, upload_id, file_name, uploaded_at, warnings) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (dateKey) DO UPDATE SET date = excluded.date, row_count = excluded.row_count, upload_id = excluded.upload_id,
      file_name = excluded.file_name, uploaded_at = excluded.uploaded_at, warnings = excluded.warnings`),
  insUpload: db.prepare('INSERT INTO uploads (kind, file_name, stored_as, size, row_count, dates, warnings, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  latestUpload: db.prepare("SELECT file_name, uploaded_at, dates FROM uploads WHERE kind = 'daily' ORDER BY id DESC LIMIT 1"),
  storedFiles: db.prepare('SELECT stored_as FROM uploads WHERE stored_as IS NOT NULL ORDER BY id DESC'),
};

const listDays = () => q.days.all().map((d) => ({ date: d.date, rows: d.row_count, fileName: d.file_name, uploadedAt: d.uploaded_at }));
const getDay = (date) => q.day.get(dateKey(date)) || null;
const visitsFor = (date) => q.visits.all(dateKey(date));
const visitsSince = (key) => q.visitsFrom.iterate(key);
const newestDayKey = () => (q.newestDay.get() || {}).k || 0;

const cell = (row, c) => {
  const v = row[c];
  if (NUMERIC_COLS.has(c)) return typeof v === 'number' && isFinite(v) ? v : null;
  return v == null ? '' : String(v);
};

// Saves one parsed daily file: each day in it replaces whatever was stored for that day; other days are untouched.
function saveDaily({ byDate, fileName, storedAs, size, warnings, user }) {
  return tx(() => {
    const at = now();
    const dates = [...byDate.keys()].sort((a, b) => dateKey(b) - dateKey(a)); // newest first
    const rowCount = dates.reduce((n, d) => n + byDate.get(d).length, 0);
    const replaced = dates.filter((d) => q.day.get(dateKey(d)));
    const up = q.insUpload.run('daily', fileName, storedAs, size, rowCount, JSON.stringify(dates), JSON.stringify(warnings), user, at);
    const uploadId = Number(up.lastInsertRowid);
    for (const d of dates) {
      const k = dateKey(d), rows = byDate.get(d);
      q.delVisits.run(k);
      for (const r of rows) q.insVisit.run(k, ...VISIT_COLS.map((c) => (c === 'date' ? d : cell(r, c))));
      q.putDay.run(k, d, rows.length, uploadId, fileName, at, JSON.stringify(warnings));
    }
    return { uploadId, dates, rowCount, replaced, uploadedAt: at };
  });
}

function latestUpload() {
  const u = q.latestUpload.get();
  return u ? { file_name: u.file_name, uploaded_at: u.uploaded_at, dates: json(u.dates, []) } : null;
}

// ---- outlet report (burn basis) ----
const qRef = {
  get: db.prepare('SELECT * FROM reference WHERE id = 1'),
  put: db.prepare(`INSERT INTO reference (id, file_name, months, outlet_count, data, uploaded_at, version) VALUES (1, ?, ?, ?, ?, ?, 1)
    ON CONFLICT (id) DO UPDATE SET file_name = excluded.file_name, months = excluded.months, outlet_count = excluded.outlet_count,
      data = excluded.data, uploaded_at = excluded.uploaded_at, version = reference.version + 1`),
};
function getReference() {
  const r = qRef.get.get();
  return r ? { file_name: r.file_name, months: json(r.months, []), outlet_count: r.outlet_count, data: json(r.data, null), uploaded_at: r.uploaded_at, version: r.version } : null;
}
function saveReference({ fileName, data, storedAs, size, user }) {
  return tx(() => {
    const at = now();
    const months = Object.keys(data.months).sort();
    const outletCount = new Set(months.flatMap((m) => Object.keys(data.months[m]))).size;
    qRef.put.run(fileName, JSON.stringify(months), outletCount, JSON.stringify(data), at);
    q.insUpload.run('reference', fileName, storedAs, size, data.stats ? data.stats.rows : null, JSON.stringify(months), '[]', user, at);
    return getReference();
  });
}

// ---- settings ----
const qSet = {
  get: db.prepare('SELECT value FROM settings WHERE key = ?'),
  put: db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'),
};
const getSetting = (key) => { const r = qSet.get.get(key); return r ? r.value : null; };
const setSetting = (key, value) => { qSet.put.run(key, value == null ? null : String(value), now()); };

module.exports = {
  db, tx, now, json, dateKey, keyToDate, DATA_DIR, FILES_DIR, VISIT_COLS,
  listDays, getDay, visitsFor, visitsSince, newestDayKey, saveDaily, latestUpload, storedFiles: () => q.storedFiles.all().map((r) => r.stored_as),
  getReference, saveReference, getSetting, setSetting,
};
